import { randomUUID } from 'crypto';
import { ScopedPrismaClient, BillingDbContext } from '../../lib/prismaScoped';
import { AppError } from '../../middleware/error';
import { XPayService } from './XPayService';
import { EnterpriseInvoiceManager } from './EnterpriseInvoiceManager';

export type DiscountType =
  | 'percentage'
  | 'volume'
  | 'loyalty'
  | 'group_code'
  | 'trial_credit';

export interface DiscountRule {
  id: string;
  code: string;
  type: DiscountType;
  percentageOff: number;
  flatAmountOffPkr: number;
  bonusTrialTokens: number;
  minOrderPkr: number;
  validFrom: string;
  validUntil: string;
  appliedBy: string;
  notes: string;
  active: boolean;
}

export interface EnterpriseInvoiceRecord {
  id: string;
  invoiceNumber: string;
  tenantId: string;
  requestedTokens: number;
  grossAmountPkr: number;
  discountAppliedPkr: number;
  netAmountPkr: number;
  discountCode?: string;
  status: 'pending_review' | 'invoiced' | 'paid_credited';
  requestedBy: string;
  approvedBy?: string;
  approvalReason?: string;
  notes?: string;
  createdAt: string;
  creditedAt?: string;
}

const DISCOUNTS_CONFIG_KEY = 'v3c_billing_discounts_v1';
const INVOICES_CONFIG_KEY = 'v3c_enterprise_invoices_v1';
const SELF_SERVE_THRESHOLD_PKR = 100_000;

/**
 * Validates that a trusted ScopedPrismaClient is provided and matches tenant context.
 * Fails closed if context is missing or forged.
 */
function validateDbClient(tenantId: string, db?: any): void {
  if (!tenantId || typeof tenantId !== 'string' || !tenantId.trim()) {
    console.warn('[DISCOUNT] Aborted: missing or invalid tenantId context');
    throw new AppError('Tenant context is required', 400);
  }

  if (!db || !db.configuration || typeof db.configuration.findFirst !== 'function') {
    console.warn(`[DISCOUNT] Aborted: missing trusted ScopedPrismaClient context for tenant ${tenantId}`);
    throw new AppError('Trusted database context is required', 403);
  }

  const boundTenantId = db.tenantId ?? db.rlsContext?.tenantId ?? db.$rlsContext?.tenantId;
  if (!boundTenantId) {
    console.warn(`[DISCOUNT] Security violation: Database client has no validated tenant identity for tenant ${tenantId}`);
    throw new AppError('Trusted scoped database context with validated tenant identity is required', 403);
  }

  if (boundTenantId !== tenantId) {
    console.warn(
      `[DISCOUNT] Security violation: Tenant context mismatch. Caller attempted to access tenant ${tenantId} using client bound to ${boundTenantId}`
    );
    throw new AppError('Cross-tenant access denied: Client context mismatch', 403);
  }
}

export class DiscountAndInvoiceService {
  private static getDefaultDiscounts(): DiscountRule[] {
    const now = new Date();
    const nextQuarter = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000);
    return [
      {
        id: 'dsc_pct_sidat15',
        code: 'SIDAT15',
        type: 'percentage',
        percentageOff: 15,
        flatAmountOffPkr: 0,
        bonusTrialTokens: 0,
        minOrderPkr: 0,
        validFrom: now.toISOString(),
        validUntil: nextQuarter.toISOString(),
        appliedBy: 'Sidat Super User',
        notes: '15% promotional discount on token top-ups for Q4',
        active: true,
      },
      {
        id: 'dsc_vol_100k',
        code: 'VOLUME10',
        type: 'volume',
        percentageOff: 10,
        flatAmountOffPkr: 0,
        bonusTrialTokens: 0,
        minOrderPkr: 100_000,
        validFrom: now.toISOString(),
        validUntil: nextQuarter.toISOString(),
        appliedBy: 'Sidat Super User',
        notes: 'Stepped 10% volume discount on orders >= PKR 100,000',
        active: true,
      },
      {
        id: 'dsc_grp_holding',
        code: 'GROUP20',
        type: 'group_code',
        percentageOff: 20,
        flatAmountOffPkr: 0,
        bonusTrialTokens: 0,
        minOrderPkr: 50_000,
        validFrom: now.toISOString(),
        validUntil: nextQuarter.toISOString(),
        appliedBy: 'Super Group Admin',
        notes: '20% conglomerate subsidiary group discount code',
        active: true,
      },
    ];
  }

  static async getDiscounts(tenantId: string, db?: ScopedPrismaClient | any): Promise<DiscountRule[]> {
    validateDbClient(tenantId, db);

    const cfg = await db.configuration.findFirst({
      where: { tenantId, key: DISCOUNTS_CONFIG_KEY },
    });
    if (!cfg) {
      const defaults = this.getDefaultDiscounts();
      await this.saveDiscounts(tenantId, defaults, db);
      return defaults;
    }
    try {
      const parsed = JSON.parse(cfg.value || '[]');
      return Array.isArray(parsed) ? parsed : this.getDefaultDiscounts();
    } catch {
      return this.getDefaultDiscounts();
    }
  }

  private static async saveDiscounts(
    tenantId: string,
    rules: DiscountRule[],
    db?: ScopedPrismaClient | any
  ): Promise<void> {
    validateDbClient(tenantId, db);

    const existing = await db.configuration.findFirst({
      where: { tenantId, key: DISCOUNTS_CONFIG_KEY },
    });
    if (existing) {
      await db.configuration.update({
        where: { id: existing.id },
        data: { value: JSON.stringify(rules), updatedAt: new Date() },
      });
    } else {
      await db.configuration.create({
        data: {
          tenantId,
          key: DISCOUNTS_CONFIG_KEY,
          value: JSON.stringify(rules),
          updatedAt: new Date(),
        },
      });
    }
  }

  static async getInvoices(tenantId: string, db?: ScopedPrismaClient | any): Promise<EnterpriseInvoiceRecord[]> {
    return EnterpriseInvoiceManager.getInvoices(tenantId, db);
  }

  private static async saveInvoices(
    tenantId: string,
    invoices: EnterpriseInvoiceRecord[],
    db?: ScopedPrismaClient | any
  ): Promise<void> {
    return EnterpriseInvoiceManager.saveInvoices(tenantId, invoices, db);
  }

  static async getOverview(tenantId: string, db?: ScopedPrismaClient | any) {
    validateDbClient(tenantId, db);

    const [discounts, invoices, quota] = await Promise.all([
      this.getDiscounts(tenantId, db),
      this.getInvoices(tenantId, db),
      XPayService.getQuotaStatus(tenantId, db),
    ]);
    return {
      selfServeThresholdPkr: SELF_SERVE_THRESHOLD_PKR,
      discounts,
      invoices,
      currentBonusTokens: quota.bonusTokens,
      totalTokenLimit: quota.totalLimit,
    };
  }

  /**
   * Creates a new discount rule (`percentage`, `volume`, `loyalty`, `group_code`, or `trial_credit`).
   * Validates date window, enforces group scope authorization, and writes immutable AuditLog under RLS.
   * Wave 4 Batch 4D: For trial_credit, executes atomic db.$scopedTransaction with Tenant tuple lock,
   * normalized discount code identity, deterministic AuditLog idempotency key, and committed record verification.
   */
  static async createDiscountRule(
    tenantId: string,
    input: {
      code: string;
      type: DiscountType;
      percentageOff?: number;
      flatAmountOffPkr?: number;
      bonusTrialTokens?: number;
      minOrderPkr?: number;
      validDays?: number;
      validFrom?: string;
      validUntil?: string;
      appliedBy?: string;
      notes?: string;
      userGroupId?: string | null;
    },
    db?: ScopedPrismaClient | any
  ): Promise<DiscountRule> {
    validateDbClient(tenantId, db);

    if (!input.code || typeof input.code !== 'string' || !input.code.trim()) {
      throw new AppError('Discount code is required', 400);
    }
    const normalizedCode = input.code.trim().toUpperCase();

    // Blueprint 6.5-DIS-04: Group discount scope enforcement
    if (input.type === 'group_code') {
      const effectiveGroup = input.userGroupId || (db as any).rlsContext?.groupId;
      if (!effectiveGroup) {
        throw new AppError('Group discount rule creation denied: Tenant does not belong to a conglomerate group', 403);
      }
    }

    const now = new Date();
    const from = input.validFrom ? new Date(input.validFrom) : now;
    const validDays = Math.max(1, Number(input.validDays || 90));
    const until = input.validUntil
      ? new Date(input.validUntil)
      : new Date(now.getTime() + validDays * 24 * 60 * 60 * 1000);

    if (until.getTime() <= from.getTime()) {
      throw new AppError('Invalid discount dates: validUntil must be after validFrom', 400);
    }

    // Wave 4 Batch 4D: Dedicated Atomic Path for trial_credit
    if (input.type === 'trial_credit') {
      const bonusTokens = Math.max(0, Math.floor(Number(input.bonusTrialTokens || 0)));
      if (bonusTokens <= 0) {
        throw new AppError('bonusTrialTokens must be a positive integer for trial_credit', 400);
      }
      if (bonusTokens > 10_000_000) {
        throw new AppError('bonusTrialTokens exceeds maximum single credit limit of 10,000,000 tokens', 400);
      }

      if (!db || typeof db.$scopedTransaction !== 'function') {
        throw new AppError(
          'Scoped transaction client ($scopedTransaction) is required for atomic trial_credit creation',
          403
        );
      }

      const auditId = `audit_trial_credit_${tenantId}_${normalizedCode}`;

      const createdRule = await db.$scopedTransaction(async (tx: any) => {
        // 1. Lock Tenant row first (consistent per-tenant lock ordering matching payment confirmation)
        const lockedTenant: any[] = await tx.$queryRaw`SELECT id FROM "Tenant" WHERE id = ${tenantId} FOR UPDATE`;
        if (!lockedTenant || lockedTenant.length === 0) {
          throw new AppError(`Tenant not found or could not be locked: ${tenantId}`, 404);
        }

        // 2. Duplicate Check: verify committed credit records
        const existingAudit = await tx.auditLog.findUnique({
          where: { id: auditId },
        });

        const cfg = await tx.configuration.findFirst({
          where: { tenantId, key: DISCOUNTS_CONFIG_KEY },
        });
        let existingDiscounts: DiscountRule[] = [];
        if (cfg?.value) {
          try {
            const parsed = JSON.parse(cfg.value);
            if (Array.isArray(parsed)) existingDiscounts = parsed;
          } catch (_) {}
        }
        const duplicateRule = existingDiscounts.find(
          (d) => d.code.toUpperCase() === normalizedCode && d.type === 'trial_credit'
        );

        if (existingAudit && duplicateRule) {
          // Committed credit record is verified: idempotent success
          return duplicateRule;
        }
        if (existingAudit || duplicateRule) {
          throw new AppError(
            `Trial credit code "${normalizedCode}" already has a committed record or collision for tenant ${tenantId}. Cannot grant duplicate credits.`,
            409
          );
        }

        // 3. Construct and persist DiscountRule under tx
        const rule: DiscountRule = {
          id: `dsc_${randomUUID().slice(0, 8)}`,
          code: normalizedCode,
          type: 'trial_credit',
          percentageOff: 0,
          flatAmountOffPkr: 0,
          bonusTrialTokens: bonusTokens,
          minOrderPkr: 0,
          validFrom: from.toISOString(),
          validUntil: until.toISOString(),
          appliedBy: input.appliedBy || 'Sidat Super User',
          notes: input.notes || 'Trial credit applied',
          active: true,
        };
        existingDiscounts.unshift(rule);

        if (cfg) {
          await tx.configuration.update({
            where: { id: cfg.id },
            data: { value: JSON.stringify(existingDiscounts), updatedAt: new Date() },
          });
        } else {
          await tx.configuration.create({
            data: {
              tenantId,
              key: DISCOUNTS_CONFIG_KEY,
              value: JSON.stringify(existingDiscounts),
              updatedAt: new Date(),
            },
          });
        }

        // 4. Update Token Quota atomically under tx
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
        if (quotaCfgRow?.value) {
          try {
            quotaData = { ...quotaData, ...JSON.parse(quotaCfgRow.value) };
          } catch (_) {}
        }
        quotaData.bonusTokens += bonusTokens;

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

        // 5. Insert deterministic AuditLog record with primary key auditId
        await tx.auditLog.create({
          data: {
            id: auditId,
            tenantId,
            action: 'TRIAL_CREDIT_GRANTED',
            resourceType: 'DiscountRule',
            resourceId: rule.id,
            details: {
              ruleId: rule.id,
              code: normalizedCode,
              bonusTrialTokens: bonusTokens,
              appliedBy: rule.appliedBy,
              creditedAt: new Date().toISOString(),
            },
            createdAt: new Date(),
          },
        });

        // 6. Workspace Notification
        try {
          await tx.notification.create({
            data: {
              tenantId,
              type: 'BILLING_TRIAL_CREDIT',
              title: 'Trial Credit Applied',
              message: `Workspace received ${bonusTokens.toLocaleString()} bonus tokens via promo code "${normalizedCode}".`,
              metadata: {
                code: normalizedCode,
                bonusTokens,
                newBalance: quotaData.bonusTokens,
              },
            },
          });
        } catch (notifErr: any) {
          console.warn('[DISCOUNT] Notification recording warning:', notifErr?.message || notifErr);
        }

        return rule;
      });

      return createdRule;
    }

    // Standard Non-Monetary Discount Rule Creation
    const discounts = await this.getDiscounts(tenantId, db);
    const rule: DiscountRule = {
      id: `dsc_${randomUUID().slice(0, 8)}`,
      code: normalizedCode,
      type: input.type || 'percentage',
      percentageOff: Math.min(100, Math.max(0, Number(input.percentageOff || 0))),
      flatAmountOffPkr: Math.max(0, Number(input.flatAmountOffPkr || 0)),
      bonusTrialTokens: 0,
      minOrderPkr: Math.max(0, Number(input.minOrderPkr || 0)),
      validFrom: from.toISOString(),
      validUntil: until.toISOString(),
      appliedBy: input.appliedBy || 'Sidat Super User',
      notes: input.notes || `${input.type} discount applied`,
      active: true,
    };

    discounts.unshift(rule);
    await this.saveDiscounts(tenantId, discounts, db);

    // Immutable Audit Log write under PostgreSQL RLS
    if (db.auditLog && typeof db.auditLog.create === 'function') {
      await db.auditLog
        .create({
          data: {
            id: randomUUID(),
            tenantId,
            action: 'DISCOUNT_RULE_CREATED',
            resourceType: 'DiscountRule',
            resourceId: rule.id,
            details: {
              ruleId: rule.id,
              code: rule.code,
              type: rule.type,
              percentageOff: rule.percentageOff,
              flatAmountOffPkr: rule.flatAmountOffPkr,
              appliedBy: rule.appliedBy,
            },
            createdAt: new Date(),
          },
        })
        .catch((err: any) => {
          console.warn('[DISCOUNT] Audit log recording warning:', err?.message || err);
        });
    }

    return rule;
  }

  /**
   * Evaluates applicable discount for an order amount and optional promo code.
   * Enforces date validity (validFrom <= now <= validUntil) and conglomerate group scoping (6.5-DIS-04).
   */
  static async evaluateDiscount(
    tenantId: string,
    grossAmountPkr: number,
    discountCode?: string,
    db?: ScopedPrismaClient | any,
    userGroupId?: string | null
  ): Promise<{
    grossAmountPkr: number;
    discountAppliedPkr: number;
    netAmountPkr: number;
    matchedRule?: DiscountRule;
  }> {
    validateDbClient(tenantId, db);

    const discounts = await this.getDiscounts(tenantId, db);
    const now = Date.now();

    let matchedRule: DiscountRule | undefined;
    if (discountCode) {
      const normalized = discountCode.trim().toUpperCase();
      matchedRule = discounts.find((d) => {
        if (!d.active || d.code !== normalized) return false;
        if (grossAmountPkr < d.minOrderPkr) return false;

        const fromTime = d.validFrom ? new Date(d.validFrom).getTime() : 0;
        const untilTime = new Date(d.validUntil).getTime();
        // Blueprint 6.5-DIS-05: Date validity enforcement
        if (now < fromTime || now > untilTime) return false;

        // Blueprint 6.5-DIS-04: Group discount scope validation
        if (d.type === 'group_code') {
          const effectiveGroup = userGroupId !== undefined ? userGroupId : (db as any).rlsContext?.groupId;
          if (!effectiveGroup) return false;
        }

        return true;
      });
    }

    // Automatic volume discount fallback if no promo code matched and order >= 100,000 PKR
    if (!matchedRule && grossAmountPkr >= SELF_SERVE_THRESHOLD_PKR) {
      matchedRule = discounts.find((d) => {
        if (!d.active || d.type !== 'volume') return false;
        if (grossAmountPkr < d.minOrderPkr) return false;

        const fromTime = d.validFrom ? new Date(d.validFrom).getTime() : 0;
        const untilTime = new Date(d.validUntil).getTime();
        return now >= fromTime && now <= untilTime;
      });
    }

    let discountAppliedPkr = 0;
    if (matchedRule) {
      if (matchedRule.percentageOff > 0) {
        discountAppliedPkr = Math.round((grossAmountPkr * matchedRule.percentageOff) / 100);
      } else if (matchedRule.flatAmountOffPkr > 0) {
        discountAppliedPkr = Math.min(grossAmountPkr, matchedRule.flatAmountOffPkr);
      }
    }

    const netAmountPkr = Math.max(0, grossAmountPkr - discountAppliedPkr);
    return {
      grossAmountPkr,
      discountAppliedPkr,
      netAmountPkr,
      matchedRule,
    };
  }

  /**
   * Submits a formal Enterprise Invoice Request (for purchases >= PKR 100,000 or custom allocations)
   * per Blueprint Section 6.3 & 6.6-INV-01. Delegated to EnterpriseInvoiceManager.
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
    return EnterpriseInvoiceManager.submitEnterpriseInvoiceRequest(tenantId, input, db);
  }

  /**
   * Sidat Super User manual credit upon invoice payment confirmation (Blueprint Sec 6.3 & 6.6-INV-02).
   * Fully atomic, idempotent, and serialized via PostgreSQL Tenant-row SELECT FOR UPDATE lock under signed RLS context.
   * Uses deterministic audit idempotency key audit_credit_inv_${tenantId}_${invoiceId}.
   * Delegated to EnterpriseInvoiceManager.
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
    return EnterpriseInvoiceManager.approveAndCreditInvoice(tenantId, invoiceId, input, db);
  }
}

export default DiscountAndInvoiceService;
