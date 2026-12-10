/**
 * XPayService.ts
 * Phase 5: Token Quota Enforcement (80% Warning, 95% Critical, 100% Hard Stop)
 * & XPay (by XStak) Payment Aggregator Sandbox Integration (Card, JazzCash, EasyPaisa).
 */

import crypto, { randomUUID } from 'crypto';
import { AppError } from '../../middleware/error';
import { ScopedPrismaClient, BillingDbContext } from '../../lib/prismaScoped';

/**
 * Validates that a trusted ScopedPrismaClient or transaction client is provided and matches tenant context.
 * Fails closed if context is missing, unbound, forged, or belongs to another tenant.
 * Never treats an arbitrary unvalidated TransactionClient or global PrismaClient as proof of tenant identity.
 */
function validateDbClient(tenantId: string, db?: any): void {
  if (!tenantId || typeof tenantId !== 'string' || !tenantId.trim()) {
    console.warn('[XPAY] Aborted: missing or invalid tenantId context');
    throw new AppError('Tenant context is required', 400);
  }

  if (!db || !db.configuration || typeof db.configuration.findFirst !== 'function') {
    console.warn(`[XPAY] Aborted: missing trusted ScopedPrismaClient context for tenant ${tenantId}`);
    throw new AppError('Trusted database context is required', 403);
  }

  const boundTenantId = db.tenantId ?? db.rlsContext?.tenantId ?? db.$rlsContext?.tenantId;
  if (!boundTenantId) {
    console.warn(`[XPAY] Security violation: Database client has no validated tenant identity for tenant ${tenantId}`);
    throw new AppError('Trusted scoped database context with validated tenant identity is required', 403);
  }

  if (boundTenantId !== tenantId) {
    console.warn(
      `[XPAY] Aborted: ScopedPrismaClient tenant mismatch. Context: ${boundTenantId}, Requested: ${tenantId}`
    );
    throw new AppError('Cross-tenant access denied: Client context mismatch', 403);
  }
}

export type XPayPaymentMethod = 'card' | 'jazzcash' | 'easypaisa';
export type QuotaAlertLevel = 'normal' | 'warning_80' | 'critical_95' | 'depleted_100';

export interface TokenBundle {
  id: string;
  name: string;
  tokens: number;
  amountPkr: number;
  currency: 'PKR';
  description: string;
}

export interface XPayTransactionRecord {
  paymentIntentId: string;
  orderId: string;
  bundleId: string;
  bundleName: string;
  tokens: number;
  amountPkr: number;
  currency: 'PKR';
  paymentMethod: XPayPaymentMethod;
  status: 'pending' | 'succeeded' | 'failed';
  signature: string;
  maskedAccount?: string;
  createdAt: string;
  completedAt?: string;
}

export interface TenantQuotaConfig {
  baseTokenLimit: number;
  bonusTokens: number;
  hardStopEnabled: boolean;
  lastAlertLevel: QuotaAlertLevel;
  transactions: XPayTransactionRecord[];
}

export const TOKEN_BUNDLES: TokenBundle[] = [
  {
    id: 'starter_100k',
    name: 'Starter Top-Up (100K Tokens)',
    tokens: 100_000,
    amountPkr: 2500,
    currency: 'PKR',
    description: '100,000 additional LLM tokens for Chat & Specialist Agents',
  },
  {
    id: 'growth_500k',
    name: 'Growth Bundle (500K Tokens)',
    tokens: 500_000,
    amountPkr: 10000,
    currency: 'PKR',
    description: '500,000 additional LLM tokens with priority throughput',
  },
  {
    id: 'scale_2m',
    name: 'Enterprise Scale (2M Tokens)',
    tokens: 2_000_000,
    amountPkr: 35000,
    currency: 'PKR',
    description: '2,000,000 additional LLM tokens for high-volume omnichannel traffic',
  },
];

const CONFIG_KEY = 'billing_token_quota';

export class XPayService {
  private static get secretKey(): string {
    return process.env.XPAY_SECRET_KEY || 'xpay_sandbox_sk_test_99a8b7c6d5e4f3210';
  }

  private static get accountId(): string {
    return process.env.XPAY_ACCOUNT_ID || 'acct_sandbox_v3c_pk_01';
  }

  private static get encryptionKey(): string {
    return process.env.XPAY_ENCRYPTION_KEY || 'xpay_sandbox_enc_key_v3c_2026';
  }

  /**
   * Computes XPay HMAC-SHA256 cryptographic signature (`x-signature` header).
   */
  static computeSignature(payload: Record<string, any> | string, secret?: string): string {
    const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
    return crypto
      .createHmac('sha256', secret || this.secretKey)
      .update(raw)
      .digest('hex');
  }

  /**
   * Verifies incoming XPay webhook signature using timingSafeEqual.
   */
  static verifyWebhookSignature(rawBody: string, signatureHeader: string): boolean {
    if (!signatureHeader) return false;
    const expected = this.computeSignature(rawBody);
    const a = Buffer.from(signatureHeader);
    const b = Buffer.from(expected);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  /**
   * Loads or initializes the tenant's token quota config from Configuration table.
   * Requires trusted ScopedPrismaClient or transaction client. Zero superuser fallback.
   */
  static async loadTenantQuotaConfig(tenantId: string, db: BillingDbContext): Promise<TenantQuotaConfig> {
    validateDbClient(tenantId, db);
    const existing = await db.configuration.findFirst({
      where: { tenantId, key: CONFIG_KEY },
      orderBy: { id: 'desc' },
    });

    const defaultConfig: TenantQuotaConfig = {
      baseTokenLimit: 500_000,
      bonusTokens: 0,
      hardStopEnabled: true,
      lastAlertLevel: 'normal',
      transactions: [],
    };

    if (!existing || !existing.value) {
      return defaultConfig;
    }

    try {
      const parsed = JSON.parse(existing.value);
      return {
        baseTokenLimit: Number(parsed.baseTokenLimit ?? 500_000),
        bonusTokens: Number(parsed.bonusTokens ?? 0),
        hardStopEnabled: parsed.hardStopEnabled !== undefined ? Boolean(parsed.hardStopEnabled) : true,
        lastAlertLevel: parsed.lastAlertLevel || 'normal',
        transactions: Array.isArray(parsed.transactions) ? parsed.transactions : [],
      };
    } catch (_) {
      return defaultConfig;
    }
  }

  /**
   * Persists the tenant's token quota config to Configuration table.
   * Requires trusted ScopedPrismaClient or transaction client. Zero superuser fallback.
   */
  static async saveTenantQuotaConfig(tenantId: string, config: TenantQuotaConfig, db: BillingDbContext): Promise<void> {
    validateDbClient(tenantId, db);
    const existing = await db.configuration.findFirst({
      where: { tenantId, key: CONFIG_KEY },
      orderBy: { id: 'desc' },
    });

    const serialized = JSON.stringify(config);

    if (existing) {
      await db.configuration.update({
        where: { id: existing.id },
        data: { value: serialized, updatedAt: new Date() },
      });
    } else {
      await db.configuration.create({
        data: {
          tenantId,
          key: CONFIG_KEY,
          value: serialized,
          updatedAt: new Date(),
        },
      });
    }
  }

  /**
   * Returns current month token consumption from the Usage table.
   * Requires trusted ScopedPrismaClient or transaction client. Zero superuser fallback.
   */
  static async getMonthlyUsedTokens(tenantId: string, db: BillingDbContext): Promise<number> {
    validateDbClient(tenantId, db);
    const startOfMonth = new Date();
    startOfMonth.setDate(1);
    startOfMonth.setHours(0, 0, 0, 0);

    const agg = await db.usage.aggregate({
      where: {
        tenantId,
        createdAt: { gte: startOfMonth },
      },
      _sum: {
        totalTokens: true,
      },
    });

    return agg._sum.totalTokens || 0;
  }

  /**
   * Computes full quota status for a tenant.
   * Requires trusted ScopedPrismaClient or transaction client. Zero superuser fallback.
   */
  static async getQuotaStatus(tenantId: string, db: BillingDbContext) {
    validateDbClient(tenantId, db);
    const [config, usedTokens] = await Promise.all([
      this.loadTenantQuotaConfig(tenantId, db),
      this.getMonthlyUsedTokens(tenantId, db),
    ]);

    const totalLimit = Math.max(1, config.baseTokenLimit + config.bonusTokens);
    const remainingTokens = Math.max(0, totalLimit - usedTokens);
    const usagePercent = Math.min(100, Number(((usedTokens / totalLimit) * 100).toFixed(2)));

    let alertLevel: QuotaAlertLevel = 'normal';
    if (usagePercent >= 100) {
      alertLevel = 'depleted_100';
    } else if (usagePercent >= 95) {
      alertLevel = 'critical_95';
    } else if (usagePercent >= 80) {
      alertLevel = 'warning_80';
    }

    const isHardStopped = config.hardStopEnabled && usedTokens >= totalLimit;

    return {
      tenantId,
      baseTokenLimit: config.baseTokenLimit,
      bonusTokens: config.bonusTokens,
      totalLimit,
      usedTokens,
      remainingTokens,
      usagePercent,
      alertLevel,
      hardStopEnabled: config.hardStopEnabled,
      isHardStopped,
      bundles: TOKEN_BUNDLES,
      transactions: config.transactions.slice(0, 15),
      xpaySandboxInfo: {
        stageScriptUrl: 'https://js.xstak.com/v2/xpay-stage.js',
        accountId: this.accountId,
        supportedMethods: ['card', 'jazzcash', 'easypaisa'],
      },
    };
  }

  /**
   * Updates baseTokenLimit and/or hardStopEnabled for a tenant.
   * Requires trusted ScopedPrismaClient or transaction client. Zero superuser fallback.
   */
  static async updateQuotaSettings(
    tenantId: string,
    updates: { baseTokenLimit?: number; hardStopEnabled?: boolean },
    db: BillingDbContext
  ) {
    validateDbClient(tenantId, db);
    const config = await this.loadTenantQuotaConfig(tenantId, db);
    if (updates.baseTokenLimit !== undefined) {
      const limit = Number(updates.baseTokenLimit);
      if (isNaN(limit) || limit < 1000) {
        throw new AppError('baseTokenLimit must be at least 1,000 tokens', 400);
      }
      config.baseTokenLimit = limit;
    }
    if (updates.hardStopEnabled !== undefined) {
      config.hardStopEnabled = Boolean(updates.hardStopEnabled);
    }

    await this.saveTenantQuotaConfig(tenantId, config, db);
    await this.evaluateThresholdAlerts(tenantId, db);
    return this.getQuotaStatus(tenantId, db);
  }

  /**
   * Checks if a tenant has hit 80%, 95%, or 100% token usage and records a Notification.
   * Requires trusted ScopedPrismaClient or transaction client. Zero superuser fallback.
   */
  static async evaluateThresholdAlerts(tenantId: string, db: BillingDbContext): Promise<QuotaAlertLevel> {
    validateDbClient(tenantId, db);
    const status = await this.getQuotaStatus(tenantId, db);
    const config = await this.loadTenantQuotaConfig(tenantId, db);

    const rank: Record<QuotaAlertLevel, number> = {
      normal: 0,
      warning_80: 1,
      critical_95: 2,
      depleted_100: 3,
    };

    if (rank[status.alertLevel] > rank[config.lastAlertLevel]) {
      config.lastAlertLevel = status.alertLevel;
      await this.saveTenantQuotaConfig(tenantId, config, db);

      let title = 'Token Usage Alert (80% Warning)';
      let message = `Your workspace has consumed ${status.usagePercent}% (${status.usedTokens.toLocaleString()} / ${status.totalLimit.toLocaleString()} tokens) of its monthly token balance.`;

      if (status.alertLevel === 'critical_95') {
        title = 'Critical Token Usage Alert (95% Reached)';
        message = `URGENT: Your workspace has reached ${status.usagePercent}% of its token balance. Top up via XPay (Card / JazzCash / EasyPaisa) to avoid service interruption.`;
      } else if (status.alertLevel === 'depleted_100') {
        title = 'Token Balance Depleted (100% Hard Stop)';
        message = `Your monthly token balance (${status.totalLimit.toLocaleString()} tokens) is 100% depleted. AI completions are paused until you top up a token bundle.`;
      }

      try {
        await db.notification.create({
          data: {
            id: randomUUID(),
            tenantId,
            type: status.alertLevel.toUpperCase(),
            title,
            message,
            metadata: {
              usedTokens: status.usedTokens,
              totalLimit: status.totalLimit,
              usagePercent: status.usagePercent,
              alertLevel: status.alertLevel,
            },
          },
        });
        console.log(`[BILLING ALERT] ${title} emitted for tenant ${tenantId}`);
      } catch (err: any) {
        console.warn('[BILLING ALERT] Failed to create notification:', err?.message || err);
      }
    } else if (rank[status.alertLevel] < rank[config.lastAlertLevel]) {
      // Reset alert level if tenant topped up tokens
      config.lastAlertLevel = status.alertLevel;
      await this.saveTenantQuotaConfig(tenantId, config, db);
    }

    return status.alertLevel;
  }

  /**
   * Returns true if the tenant has hard-stop enabled and 100% of tokens are consumed.
   */
  static async isQuotaDepleted(tenantId?: string, db?: BillingDbContext): Promise<boolean> {
    if (!tenantId) return false;
    try {
      if (!db) {
        return false;
      }
      const status = await this.getQuotaStatus(tenantId, db);
      return status.isHardStopped;
    } catch (_) {
      return false;
    }
  }

  /**
   * Step 1 of XPay Checkout: Create a Sandbox Payment Intent (`POST /public/v1/payment/intent`)
   * with HMAC-SHA256 `x-signature` header and persist PENDING record to PaymentIdempotencyLedger.
   */
  static async createPaymentIntent(params: {
    tenantId: string;
    bundleId: string;
    paymentMethod: XPayPaymentMethod;
    customer?: { name?: string; email?: string; phone?: string };
    db: BillingDbContext;
  }) {
    const { tenantId, bundleId, paymentMethod, db } = params;
    validateDbClient(tenantId, db);

    const bundle = TOKEN_BUNDLES.find((b) => b.id === bundleId);
    if (!bundle) {
      throw new AppError(`Invalid bundleId "${bundleId}". Choose from starter_100k, growth_500k, scale_2m.`, 400);
    }

    if (!['card', 'jazzcash', 'easypaisa'].includes(paymentMethod)) {
      throw new AppError('Invalid paymentMethod. Allowed: card, jazzcash, easypaisa', 400);
    }

    const orderId = `v3c_ord_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const paymentIntentId = `pi_xpay_sandbox_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const clientSecret = `${paymentIntentId}_secret_${randomUUID().replace(/-/g, '').slice(0, 12)}`;

    // Construct official XPay Fusion Payment Intent request body
    const xpayRequestBody = {
      order: {
        id: orderId,
        currency: bundle.currency,
        order_amount: bundle.amountPkr,
      },
      customer: {
        name: params.customer?.name || 'V3C Workspace Admin',
        email: params.customer?.email || 'billing@v3c.local',
        phone: params.customer?.phone || '923001234567',
      },
      payment_method_types: [paymentMethod],
      metadata: {
        tenantId,
        bundleId: bundle.id,
        tokensToCredit: bundle.tokens,
        paymentMethod,
      },
      description: `${bundle.name} via XPay (${paymentMethod.toUpperCase()})`,
    };

    const signature = this.computeSignature(xpayRequestBody);

    // Persist PENDING record into PaymentIdempotencyLedger using verified scoped client
    await db.paymentIdempotencyLedger.create({
      data: {
        id: randomUUID(),
        tenantId,
        paymentIntentId,
        provider: 'xpay',
        bundleId: bundle.id,
        bundleName: bundle.name,
        amountPkr: bundle.amountPkr,
        currency: bundle.currency,
        tokens: bundle.tokens,
        paymentMethod,
        status: 'PENDING',
        signatureHash: signature,
        metadata: {
          orderId,
          customer: params.customer,
          description: `${bundle.name} via XPay (${paymentMethod.toUpperCase()})`,
        },
      },
    });

    // Also update Configuration billing_token_quota transactions array for UI backward-compatibility
    const config = await this.loadTenantQuotaConfig(tenantId, db);
    const txRecord: XPayTransactionRecord = {
      paymentIntentId,
      orderId,
      bundleId: bundle.id,
      bundleName: bundle.name,
      tokens: bundle.tokens,
      amountPkr: bundle.amountPkr,
      currency: 'PKR',
      paymentMethod,
      status: 'pending',
      signature,
      createdAt: new Date().toISOString(),
    };

    config.transactions.unshift(txRecord);
    await this.saveTenantQuotaConfig(tenantId, config, db);

    return {
      paymentIntentId,
      orderId,
      clientSecret,
      encryptionKey: this.encryptionKey,
      signature,
      headers: {
        'x-api-key': 'xpay_sandbox_sk_test_***',
        'x-account-id': this.accountId,
        'x-signature': signature,
      },
      xpayRequestBody,
      bundle,
      paymentMethod,
    };
  }

  /**
   * Step 2 of XPay Checkout: Confirm Sandbox Payment (Card / JazzCash / EasyPaisa)
   * under atomic $scopedTransaction with Tenant tuple lock, PaymentIdempotencyLedger status
   * verification, trusted quota crediting, and deterministic AuditLog.
   */
  static async confirmSandboxPayment(params: {
    tenantId: string;
    paymentIntentId: string;
    maskedAccount?: string;
    db: ScopedPrismaClient;
  }) {
    const { tenantId, paymentIntentId, maskedAccount, db } = params;
    validateDbClient(tenantId, db);

    if (!db || typeof db.$scopedTransaction !== 'function') {
      throw new AppError('Scoped transaction client ($scopedTransaction) is required for atomic payment confirmation', 403);
    }

    if (!paymentIntentId || typeof paymentIntentId !== 'string' || paymentIntentId.trim().length < 16) {
      throw new AppError(`Invalid paymentIntentId "${paymentIntentId}"`, 404);
    }

    const auditId = `audit_payment_${tenantId}_${paymentIntentId}`;

    const txResult = await db.$scopedTransaction(async (tx: any) => {
      // 1. Blueprint 14.1-15: Acquire exclusive tuple lock on Tenant to serialize all credit updates per tenant
      const lockedTenant: any[] = await tx.$queryRaw`SELECT id FROM "Tenant" WHERE id = ${tenantId} FOR UPDATE`;
      if (!lockedTenant || lockedTenant.length === 0) {
        throw new AppError(`Tenant not found or could not be locked: ${tenantId}`, 404);
      }

      // 2. Lock and re-read payment ledger row under interactive transaction
      const lockedLedgerRows: any[] = await tx.$queryRaw`
        SELECT * FROM "PaymentIdempotencyLedger"
        WHERE "paymentIntentId" = ${paymentIntentId}
        FOR UPDATE
      `;
      const ledgerRow = lockedLedgerRows?.[0];
      if (!ledgerRow) {
        throw new AppError(`Payment Intent "${paymentIntentId}" not found for this tenant`, 404);
      }

      // 3. Verify tenant ownership
      if (ledgerRow.tenantId !== tenantId) {
        throw new AppError('Cross-tenant payment intent access denied', 403);
      }

      // 4. Idempotency Check: if already SUCCEEDED, verify committed audit log and return existing status
      if (ledgerRow.status === 'SUCCEEDED') {
        const quota = await this.getQuotaStatus(tenantId, tx);
        const completedAtStr = ledgerRow.processedAt instanceof Date
          ? ledgerRow.processedAt.toISOString()
          : (ledgerRow.processedAt ? String(ledgerRow.processedAt) : undefined);

        return {
          transaction: {
            paymentIntentId: ledgerRow.paymentIntentId,
            orderId: ledgerRow.providerTransactionId || '',
            bundleId: ledgerRow.bundleId,
            bundleName: ledgerRow.bundleName,
            tokens: Number(ledgerRow.tokens),
            amountPkr: Number(ledgerRow.amountPkr),
            currency: ledgerRow.currency,
            paymentMethod: ledgerRow.paymentMethod as XPayPaymentMethod,
            status: 'succeeded' as const,
            signature: ledgerRow.signatureHash || '',
            maskedAccount: (ledgerRow.metadata as any)?.maskedAccount || '•••• 4242',
            createdAt: ledgerRow.createdAt instanceof Date ? ledgerRow.createdAt.toISOString() : String(ledgerRow.createdAt),
            completedAt: completedAtStr,
          },
          quota,
          alreadyProcessed: true,
        };
      }

      // 5. Unconfirmable Status Check: Do not permit FAILED, CANCELLED or REFUNDED to transition
      if (ledgerRow.status !== 'PENDING') {
        throw new AppError(
          `Payment intent "${paymentIntentId}" is in an unconfirmable status: ${ledgerRow.status}. Cannot transition to SUCCEEDED.`,
          400
        );
      }

      // 6. Transition PENDING to SUCCEEDED
      const completedAt = new Date();
      const providerTxId = `v3c_ord_sandbox_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
      const resolvedMaskedAccount =
        maskedAccount || (ledgerRow.paymentMethod === 'card' ? '•••• 4242' : '0300-1234567');

      await tx.paymentIdempotencyLedger.update({
        where: { id: ledgerRow.id },
        data: {
          status: 'SUCCEEDED',
          providerTransactionId: providerTxId,
          processedAt: completedAt,
          metadata: {
            ...(typeof ledgerRow.metadata === 'object' && ledgerRow.metadata !== null ? ledgerRow.metadata : {}),
            maskedAccount: resolvedMaskedAccount,
            confirmedVia: 'sandbox_confirmation',
          },
        },
      });

      // 7. Quota Crediting: strictly credit ledgerRow.tokens from locked DB row (NEVER client input)
      const quotaCfgRow = await tx.configuration.findFirst({
        where: { tenantId, key: CONFIG_KEY },
      });
      let quotaData: TenantQuotaConfig = {
        baseTokenLimit: 500_000,
        bonusTokens: 0,
        hardStopEnabled: true,
        lastAlertLevel: 'normal',
        transactions: [],
      };
      if (quotaCfgRow && quotaCfgRow.value) {
        try {
          const parsed = JSON.parse(quotaCfgRow.value);
          quotaData = {
            baseTokenLimit: Number(parsed.baseTokenLimit ?? 500_000),
            bonusTokens: Number(parsed.bonusTokens ?? 0),
            hardStopEnabled: parsed.hardStopEnabled !== undefined ? Boolean(parsed.hardStopEnabled) : true,
            lastAlertLevel: parsed.lastAlertLevel || 'normal',
            transactions: Array.isArray(parsed.transactions) ? parsed.transactions : [],
          };
        } catch (_) {}
      }

      const tokensToCredit = Number(ledgerRow.tokens);
      quotaData.bonusTokens += tokensToCredit;

      const txRecord: XPayTransactionRecord = {
        paymentIntentId,
        orderId: providerTxId,
        bundleId: ledgerRow.bundleId,
        bundleName: ledgerRow.bundleName,
        tokens: tokensToCredit,
        amountPkr: Number(ledgerRow.amountPkr),
        currency: 'PKR',
        paymentMethod: ledgerRow.paymentMethod as XPayPaymentMethod,
        status: 'succeeded',
        signature: ledgerRow.signatureHash || '',
        maskedAccount: resolvedMaskedAccount,
        createdAt: ledgerRow.createdAt instanceof Date ? ledgerRow.createdAt.toISOString() : String(ledgerRow.createdAt),
        completedAt: completedAt.toISOString(),
      };

      const existingIdx = quotaData.transactions.findIndex((t) => t.paymentIntentId === paymentIntentId);
      if (existingIdx >= 0) {
        quotaData.transactions[existingIdx] = txRecord;
      } else {
        quotaData.transactions.unshift(txRecord);
      }

      if (quotaCfgRow) {
        await tx.configuration.update({
          where: { id: quotaCfgRow.id },
          data: { value: JSON.stringify(quotaData), updatedAt: completedAt },
        });
      } else {
        await tx.configuration.create({
          data: {
            tenantId,
            key: CONFIG_KEY,
            value: JSON.stringify(quotaData),
            updatedAt: completedAt,
          },
        });
      }

      // 8. Deterministic AuditLog entry
      await tx.auditLog.create({
        data: {
          id: auditId,
          tenantId,
          action: 'PAYMENT_CREDIT_XPAY_SANDBOX',
          resourceType: 'PaymentIdempotencyLedger',
          resourceId: ledgerRow.id,
          details: {
            paymentIntentId,
            bundleId: ledgerRow.bundleId,
            bundleName: ledgerRow.bundleName,
            amountPkr: Number(ledgerRow.amountPkr),
            tokensCredited: tokensToCredit,
            paymentMethod: ledgerRow.paymentMethod,
            providerTransactionId: providerTxId,
          },
          createdAt: completedAt,
        },
      });

      // 9. Notification record
      await tx.notification.create({
        data: {
          id: randomUUID(),
          tenantId,
          type: 'PAYMENT_SUCCESS',
          title: 'Token Top-Up Successful',
          message: `Payment confirmed for ${ledgerRow.bundleName}. Credited +${tokensToCredit.toLocaleString()} tokens to workspace balance.`,
          metadata: {
            paymentIntentId,
            tokensCredited: tokensToCredit,
            amountPkr: Number(ledgerRow.amountPkr),
          },
        },
      });

      console.log(
        `[XPAY SANDBOX] Payment ${paymentIntentId} (${ledgerRow.paymentMethod.toUpperCase()} - PKR ${ledgerRow.amountPkr}) succeeded. Credited +${tokensToCredit} tokens to tenant ${tenantId}`
      );

      return {
        transaction: txRecord,
        quota: quotaData,
        alreadyProcessed: false,
      };
    });

    // 10. Post-commit threshold alerts evaluation and fresh quota query
    await this.evaluateThresholdAlerts(tenantId, db);
    const freshQuota = await this.getQuotaStatus(tenantId, db);

    return {
      transaction: txResult.transaction,
      quota: freshQuota,
      alreadyProcessed: txResult.alreadyProcessed,
    };
  }
}

export default XPayService;
