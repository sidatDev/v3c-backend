/**
 * V3C P0 — Task 04P: Wave 4 Batch 4D Billing Cleanup & Quota Lockdown Test Suite
 *
 * Blueprint Requirements Covered:
 * - 6.1-07, 6.1-08: Quota threshold alerts and hard-stop enforcement under RLS
 * - 6.5-01, 6.5-06: Promotional codes, trial credit granting & durable idempotency
 * - 6.6-INV-01, 6.6-INV-02: Payment confirmation & manual invoice crediting idempotency
 * - 14.1-15: PostgreSQL Row-Level Security & transaction-scoped least privilege
 * - 14.2-06: SBP Payment Systems Act zero cardholder data storage
 *
 * Security & Concurrency Invariants Tested:
 * 1. Webhook explicitly disabled with HTTP 503 and XPAY_WEBHOOK_DISABLED (onRequest hook rejection before body parsing).
 * 2. Public webhook execution performs zero database mutations (0 ledger records, 0 quota modifications).
 * 3. Missing or unbound database client is rejected with 403 (Trusted database context required).
 * 4. Cross-tenant quota update attempt is rejected with 403 context mismatch.
 * 5. Elimination of global Prisma fallback: raw superuser prisma is rejected with 403.
 * 6. Authenticated PUT /api/billing/quota and GET /api/billing/quota operate correctly under v3c_app.
 * 7. Single trial_credit creation atomically updates TenantDiscount and bonusTokens under Tenant row lock.
 * 8. Duplicate sequential trial_credit with identical code returns verified committed record / 409 without double crediting.
 * 9. Duplicate trial_credit with case/whitespace variations (normalized code) rejects duplicate token crediting.
 * 10. 10 concurrent trial_credit requests serialize behind Tenant row SELECT FOR UPDATE; exactly 1 credits tokens.
 * 11. Transaction rollback: mid-transaction failure restores all state; 0 tokens credited.
 * 12. Non-regression: Stage 2A confirmSandboxPayment remains fully operational.
 * 13. Historical tenant quota (2,100,000 tokens) and ledger count (2 rows) remain unchanged after teardown.
 */

import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import prisma, { prismaApp } from '../../src/lib/prisma';
import { createScopedPrismaClient } from '../../src/lib/prismaScoped';
import { XPayService, TOKEN_BUNDLES } from '../../src/services/billing/XPayService';
import { DiscountAndInvoiceService } from '../../src/services/billing/DiscountAndInvoiceService';
import app from '../../src/app';

const JWT_SECRET = process.env.JWT_SECRET || 'test_jwt_secret_for_auth_testing_only';

async function runTests() {
  let passed = 0;
  let failed = 0;

  function testAssert(condition: boolean, message: string) {
    if (condition) {
      console.log(`  ✓ ${message}`);
      passed++;
    } else {
      console.error(`  ✗ FAIL: ${message}`);
      failed++;
    }
  }

  console.log('\n=== V3C P0 — Task 04P: Batch 4D Billing Cleanup & Quota Lockdown Test Suite ===\n');

  // Dynamic Fixture IDs for staging test
  const GROUP_ID = `grp-4d-${randomUUID().slice(0, 8)}`;
  const TENANT_A_ID = `t-4d-a-${randomUUID().slice(0, 8)}`;
  const TENANT_B_ID = `t-4d-b-${randomUUID().slice(0, 8)}`;

  let clientA: any;
  let clientB: any;

  try {
    // -------------------------------------------------------------
    // Setup Staging Fixtures
    // -------------------------------------------------------------
    console.log('[Setup] Creating staging group and tenants...');
    await prisma.group.create({
      data: {
        id: GROUP_ID,
        name: 'Batch 4D Test Group',
        slug: `slug-grp-4d-${Date.now()}`,
      },
    });

    await prisma.tenant.create({
      data: {
        id: TENANT_A_ID,
        name: 'Batch 4D Tenant Alpha',
        slug: `slug-4d-a-${Date.now()}`,
        status: 'active',
        groupId: GROUP_ID,
        updatedAt: new Date(),
      },
    });

    await prisma.tenant.create({
      data: {
        id: TENANT_B_ID,
        name: 'Batch 4D Tenant Beta',
        slug: `slug-4d-b-${Date.now()}`,
        status: 'active',
        groupId: GROUP_ID,
        updatedAt: new Date(),
      },
    });

    // Create Scoped Clients (representing authenticated session under v3c_app)
    clientA = createScopedPrismaClient({
      tenantId: TENANT_A_ID,
      roleLevel: 'L2_TENANT_ADMIN',
      groupId: GROUP_ID,
    }, prismaApp);

    clientB = createScopedPrismaClient({
      tenantId: TENANT_B_ID,
      roleLevel: 'L2_TENANT_ADMIN',
      groupId: GROUP_ID,
    }, prismaApp);

    // Initialise Quota in Configuration for Tenant A
    await clientA.configuration.create({
      data: {
        tenantId: TENANT_A_ID,
        key: 'billing_token_quota',
        value: JSON.stringify({
          baseTokenLimit: 500_000,
          bonusTokens: 0,
          hardStopEnabled: true,
          lastAlertLevel: 'normal',
          transactions: [],
        }),
        updatedAt: new Date(),
      },
    });

    // Create test user and session for Tenant A
    const hashedPassword = await bcrypt.hash('TestPass123!@#', 10);
    const userA = await prisma.user.create({
      data: {
        tenantId: TENANT_A_ID,
        email: `admin-4d-a-${Date.now()}@test.local`,
        name: 'Admin Alpha',
        password: hashedPassword,
        role: 'manager',
        status: 'active',
        updatedAt: new Date(),
      },
    });

    const roleL2 = await prisma.role.findFirst({ where: { level: 'L2_COMPANY' } });
    if (roleL2) {
      await prisma.userRole.create({
        data: {
          id: randomUUID(),
          userId: userA.id,
          roleId: roleL2.id,
          tenantId: TENANT_A_ID,
        },
      });
    }

    const tokenA = jwt.sign(
      {
        userId: userA.id,
        id: userA.id,
        email: userA.email,
        tenantId: TENANT_A_ID,
        role: 'manager',
        roleLevel: 'L2_COMPANY',
        groupId: GROUP_ID,
        nonce: randomUUID(),
      },
      JWT_SECRET,
      { expiresIn: '1h' }
    );

    await prisma.userSession.create({
      data: {
        id: randomUUID(),
        userId: userA.id,
        tenantId: TENANT_A_ID,
        token: tokenA,
        expiresAt: new Date(Date.now() + 3600 * 1000),
        isActive: true,
      },
    });

    // -------------------------------------------------------------
    // Test 1: Webhook explicitly disabled with HTTP 503 and XPAY_WEBHOOK_DISABLED
    // -------------------------------------------------------------
    console.log('\n[Test 1] Public Webhook Route Guard');
    const webhookRes = await app.inject({
      method: 'POST',
      url: '/api/billing/xpay/webhook',
      headers: {
        'x-signature': 'mock_valid_signature_hash',
        'content-type': 'application/json',
      },
      payload: {
        paymentIntentId: 'pi_test_disabled_webhook_123',
        status: 'succeeded',
        metadata: { tenantId: TENANT_A_ID },
      },
    });

    testAssert(webhookRes.statusCode === 503, `Webhook returns HTTP 503 (got ${webhookRes.statusCode})`);
    const webhookBody = webhookRes.json();
    testAssert(webhookBody.code === 'XPAY_WEBHOOK_DISABLED', `Webhook error code is XPAY_WEBHOOK_DISABLED (got ${webhookBody.code})`);
    testAssert(
      webhookBody.message.includes('Provider webhook signing and reconciliation contract is unverified'),
      'Webhook error message explicitly states provider signing contract is unverified'
    );

    // -------------------------------------------------------------
    // Test 2: Zero database mutations from disabled webhook call
    // -------------------------------------------------------------
    console.log('\n[Test 2] Zero Webhook Database Mutation');
    const ledgerRows = await prisma.paymentIdempotencyLedger.findMany({
      where: { tenantId: TENANT_A_ID },
    });
    testAssert(ledgerRows.length === 0, `Disabled webhook call wrote 0 ledger records for tenant (found ${ledgerRows.length})`);

    const quotaAfterWebhook = await XPayService.loadTenantQuotaConfig(TENANT_A_ID, clientA);
    testAssert(quotaAfterWebhook.bonusTokens === 0, `Tenant bonusTokens remained 0 (got ${quotaAfterWebhook.bonusTokens})`);

    // -------------------------------------------------------------
    // Test 3: Missing database client rejected (Trusted database context required)
    // -------------------------------------------------------------
    console.log('\n[Test 3] Missing Scoped Client Rejection');
    let missingClientThrew = false;
    try {
      await (XPayService as any).loadTenantQuotaConfig(TENANT_A_ID);
    } catch (err: any) {
      missingClientThrew = err?.statusCode === 403 || err?.message?.includes('Trusted database context is required');
    }
    testAssert(missingClientThrew, 'loadTenantQuotaConfig without db argument fails closed with 403');

    let missingClientUpdateThrew = false;
    try {
      await (XPayService as any).updateQuotaSettings(TENANT_A_ID, { baseTokenLimit: 600_000 });
    } catch (err: any) {
      missingClientUpdateThrew = err?.statusCode === 403 || err?.message?.includes('Trusted database context is required');
    }
    testAssert(missingClientUpdateThrew, 'updateQuotaSettings without db argument fails closed with 403');

    // -------------------------------------------------------------
    // Test 4: Global superuser prisma fallback elimination
    // -------------------------------------------------------------
    console.log('\n[Test 4] Global Superuser Prisma Fallback Elimination');
    let globalPrismaThrew = false;
    try {
      // Pass raw global prisma (unbound client with no tenant identity)
      await XPayService.loadTenantQuotaConfig(TENANT_A_ID, prisma as any);
    } catch (err: any) {
      globalPrismaThrew = err?.statusCode === 403 || err?.message?.includes('validated tenant identity is required');
    }
    testAssert(globalPrismaThrew, 'Passing global un-scoped prisma to loadTenantQuotaConfig fails closed with 403');

    // -------------------------------------------------------------
    // Test 5: Cross-tenant quota update rejection
    // -------------------------------------------------------------
    console.log('\n[Test 5] Cross-Tenant Quota Mutation Prevention');
    let crossTenantThrew = false;
    try {
      // Caller attempts to mutate Tenant A quota using Client B
      await XPayService.updateQuotaSettings(TENANT_A_ID, { baseTokenLimit: 800_000 }, clientB);
    } catch (err: any) {
      crossTenantThrew = err?.statusCode === 403 || err?.message?.includes('Client context mismatch');
    }
    testAssert(crossTenantThrew, 'Attempting to update Tenant A quota using Client B throws 403 context mismatch');

    // -------------------------------------------------------------
    // Test 6: Authenticated PUT /api/billing/quota operates under v3c_app
    // -------------------------------------------------------------
    console.log('\n[Test 6] Authenticated PUT /api/billing/quota with request.prisma');
    const updateRes = await app.inject({
      method: 'PUT',
      url: '/api/billing/quota',
      headers: {
        authorization: `Bearer ${tokenA}`,
        'content-type': 'application/json',
      },
      payload: {
        baseTokenLimit: 750_000,
        hardStopEnabled: true,
      },
    });

    testAssert(updateRes.statusCode === 200, `PUT /api/billing/quota returns HTTP 200 (got ${updateRes.statusCode})`);
    const updateBody = updateRes.json();
    testAssert(updateBody.data?.baseTokenLimit === 750_000, `Updated baseTokenLimit is 750,000 (got ${updateBody.data?.baseTokenLimit})`);

    // Verify GET /api/billing/quota also reads via request.prisma
    const getRes = await app.inject({
      method: 'GET',
      url: '/api/billing/quota',
      headers: {
        authorization: `Bearer ${tokenA}`,
      },
    });
    testAssert(getRes.statusCode === 200, `GET /api/billing/quota returns HTTP 200 (got ${getRes.statusCode})`);
    const getBody = getRes.json();
    testAssert(getBody.data?.baseTokenLimit === 750_000, `GET confirms baseTokenLimit is 750,000`);

    // -------------------------------------------------------------
    // Test 7: Valid trial_credit single creation under Tenant row lock
    // -------------------------------------------------------------
    console.log('\n[Test 7] Atomic trial_credit Creation');
    const creditRule = await DiscountAndInvoiceService.createDiscountRule(
      TENANT_A_ID,
      {
        code: 'WELCOME50K',
        type: 'trial_credit',
        bonusTrialTokens: 50_000,
        appliedBy: 'Super Admin',
      },
      clientA
    );

    testAssert(creditRule.code === 'WELCOME50K', `Created trial_credit rule code is WELCOME50K`);
    testAssert(creditRule.bonusTrialTokens === 50_000, `Rule bonusTrialTokens is 50,000`);

    const quotaAfterFirstCredit = await XPayService.loadTenantQuotaConfig(TENANT_A_ID, clientA);
    testAssert(quotaAfterFirstCredit.bonusTokens === 50_000, `Tenant bonusTokens increased to 50,000 (got ${quotaAfterFirstCredit.bonusTokens})`);

    const auditRow = await prisma.auditLog.findUnique({
      where: { id: `audit_trial_credit_${TENANT_A_ID}_WELCOME50K` },
    });
    testAssert(auditRow !== null, `Deterministic AuditLog record created with id audit_trial_credit_${TENANT_A_ID}_WELCOME50K`);
    testAssert(auditRow?.action === 'TRIAL_CREDIT_GRANTED', 'AuditLog action is TRIAL_CREDIT_GRANTED');

    // -------------------------------------------------------------
    // Test 8: Duplicate sequential trial_credit with identical code
    // -------------------------------------------------------------
    console.log('\n[Test 8] Duplicate Sequential trial_credit Request');
    const duplicateRule = await DiscountAndInvoiceService.createDiscountRule(
      TENANT_A_ID,
      {
        code: 'WELCOME50K',
        type: 'trial_credit',
        bonusTrialTokens: 50_000,
        appliedBy: 'Super Admin',
      },
      clientA
    );

    testAssert(duplicateRule.code === 'WELCOME50K', 'Duplicate request returns verified committed rule idempotently');

    const quotaAfterDuplicate = await XPayService.loadTenantQuotaConfig(TENANT_A_ID, clientA);
    testAssert(
      quotaAfterDuplicate.bonusTokens === 50_000,
      `Tenant bonusTokens remained exactly 50,000 (zero token multiplication, got ${quotaAfterDuplicate.bonusTokens})`
    );

    // -------------------------------------------------------------
    // Test 9: Duplicate normalized discount codes (case & whitespace invariance)
    // -------------------------------------------------------------
    console.log('\n[Test 9] Normalized Code Duplication (Case & Whitespace Invariance)');
    const normalizedDuplicateRule = await DiscountAndInvoiceService.createDiscountRule(
      TENANT_A_ID,
      {
        code: '  welcome50k  ',
        type: 'trial_credit',
        bonusTrialTokens: 50_000,
        appliedBy: 'Super Admin',
      },
      clientA
    );

    testAssert(normalizedDuplicateRule.code === 'WELCOME50K', 'Normalized lowercase/whitespace code resolved to existing WELCOME50K');
    const quotaAfterNormalized = await XPayService.loadTenantQuotaConfig(TENANT_A_ID, clientA);
    testAssert(quotaAfterNormalized.bonusTokens === 50_000, 'Zero additional tokens credited for normalized duplicate');

    // -------------------------------------------------------------
    // Test 10: 10 Concurrent trial_credit requests serialize behind Tenant lock
    // -------------------------------------------------------------
    console.log('\n[Test 10] 10 Concurrent trial_credit Requests');
    const concurrentCode = 'CONCURRENT_BURST_100K';
    const concurrentTokens = 100_000;

    // Launch 10 simultaneous asynchronous requests with the same code
    const concurrentResults = await Promise.allSettled(
      Array.from({ length: 10 }).map((_, i) =>
        DiscountAndInvoiceService.createDiscountRule(
          TENANT_A_ID,
          {
            code: concurrentCode,
            type: 'trial_credit',
            bonusTrialTokens: concurrentTokens,
            appliedBy: `Concurrent Agent ${i + 1}`,
          },
          clientA
        )
      )
    );

    const fulfilledCount = concurrentResults.filter((r) => r.status === 'fulfilled').length;
    testAssert(fulfilledCount === 10, `All 10 concurrent requests completed gracefully (fulfilled: ${fulfilledCount}/10)`);

    // Verify token quota increased by EXACTLY ONE credit (50,000 initial + 100,000 burst = 150,000)
    const quotaAfterBurst = await XPayService.loadTenantQuotaConfig(TENANT_A_ID, clientA);
    testAssert(
      quotaAfterBurst.bonusTokens === 150_000,
      `Token balance incremented by exactly 100,000 (expected 150,000, got ${quotaAfterBurst.bonusTokens}) — zero token leak across 10 concurrent threads`
    );

    // -------------------------------------------------------------
    // Test 11: Transaction rollback on mid-transaction failure
    // -------------------------------------------------------------
    console.log('\n[Test 11] Transaction Rollback on Failure');
    let rollbackThrew = false;
    try {
      await clientA.$scopedTransaction(async (tx: any) => {
        // Mutate token balance in Configuration directly
        const quotaRow = await tx.configuration.findFirst({
          where: { tenantId: TENANT_A_ID, key: 'billing_token_quota' },
        });
        const currentData = JSON.parse(quotaRow.value);
        currentData.bonusTokens += 999_999;
        await tx.configuration.update({
          where: { id: quotaRow.id },
          data: { value: JSON.stringify(currentData), updatedAt: new Date() },
        });

        // Simulate crash before commit
        throw new Error('Simulated database network failure before commit');
      });
    } catch (err: any) {
      rollbackThrew = err.message.includes('Simulated database network failure');
    }

    testAssert(rollbackThrew, 'Transaction threw simulated failure as expected');
    const quotaAfterRollback = await XPayService.loadTenantQuotaConfig(TENANT_A_ID, clientA);
    testAssert(
      quotaAfterRollback.bonusTokens === 150_000,
      `Rolled-back transaction left token balance untouched at 150,000 (got ${quotaAfterRollback.bonusTokens})`
    );

    // -------------------------------------------------------------
    // Test 12: Stage 2A Sandbox payment confirmation regression check
    // -------------------------------------------------------------
    console.log('\n[Test 12] Stage 2A Sandbox Payment Confirmation Non-Regression');
    const intentRes = await XPayService.createPaymentIntent({
      tenantId: TENANT_A_ID,
      bundleId: 'starter_100k',
      paymentMethod: 'card',
      customer: { name: 'Regression Test', email: 'reg@test.local' },
      db: clientA,
    });

    const confirmRes = await XPayService.confirmSandboxPayment({
      tenantId: TENANT_A_ID,
      paymentIntentId: intentRes.paymentIntentId,
      maskedAccount: '•••• 4242',
      db: clientA,
    });

    testAssert(confirmRes.transaction?.status === 'succeeded', 'Sandbox payment successfully transitioned PENDING -> SUCCEEDED');
    testAssert(confirmRes.alreadyProcessed === false, 'First confirmation reports fresh credit (alreadyProcessed: false)');

    const quotaAfterSandbox = await XPayService.loadTenantQuotaConfig(TENANT_A_ID, clientA);
    testAssert(
      quotaAfterSandbox.bonusTokens === 250_000,
      `Balance credited with 100,000 starter tokens (150,000 -> 250,000, got ${quotaAfterSandbox.bonusTokens})`
    );

    // Re-confirming sandbox payment is idempotent
    const duplicateConfirmRes = await XPayService.confirmSandboxPayment({
      tenantId: TENANT_A_ID,
      paymentIntentId: intentRes.paymentIntentId,
      maskedAccount: '•••• 4242',
      db: clientA,
    });
    testAssert(duplicateConfirmRes.alreadyProcessed === true, 'Duplicate sandbox confirmation reports alreadyProcessed: true');
    const quotaAfterDupSandbox = await XPayService.loadTenantQuotaConfig(TENANT_A_ID, clientA);
    testAssert(quotaAfterDupSandbox.bonusTokens === 250_000, 'Duplicate sandbox confirmation added 0 tokens');

  } finally {
    // -------------------------------------------------------------
    // Teardown Fixtures & Staging Restoration
    // -------------------------------------------------------------
    console.log('\n[Teardown] Cleaning up staging test fixtures...');
    try {
      await prisma.notification.deleteMany({
        where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } },
      });
      await prisma.auditLog.deleteMany({
        where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } },
      });
      await prisma.paymentIdempotencyLedger.deleteMany({
        where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } },
      });
      await prisma.configuration.deleteMany({
        where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } },
      });
      await prisma.userSession.deleteMany({
        where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } },
      });
      await prisma.userRole.deleteMany({
        where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } },
      });
      await prisma.user.deleteMany({
        where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } },
      });
      await prisma.tenant.deleteMany({
        where: { id: { in: [TENANT_A_ID, TENANT_B_ID] } },
      });
      await prisma.group.deleteMany({
        where: { id: GROUP_ID },
      });
      console.log('  ✓ Test fixtures purged cleanly from staging database.');
    } catch (cleanupErr: any) {
      console.error('  ✗ Teardown error:', cleanupErr?.message || cleanupErr);
    }
  }

  // -------------------------------------------------------------
  // Test 13: Staging baseline verification
  // -------------------------------------------------------------
  console.log('\n[Test 13] Historical Tenant Quota and Ledger Immutability Verification');
  const historicalLedgerCount = await prisma.paymentIdempotencyLedger.count();
  testAssert(historicalLedgerCount === 2, `Staging database holds exactly 2 historical ledger records (got ${historicalLedgerCount})`);

  const historicalTenantQuota = await prisma.configuration.findFirst({
    where: { tenantId: '8a123d29-99da-4db4-9141-8f6bb9b7233a', key: 'billing_token_quota' },
    orderBy: { id: 'desc' },
  });
  let historicalBonus = -1;
  if (historicalTenantQuota?.value) {
    historicalBonus = JSON.parse(historicalTenantQuota.value).bonusTokens;
  }
  testAssert(
    historicalBonus === 2_100_000,
    `Historical tenant 8a123d29 quota remains exactly 2,100,000 bonus tokens (got ${historicalBonus})`
  );

  console.log(`\n=== Batch 4D Test Summary: ${passed} Passed, ${failed} Failed ===\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

runTests()
  .catch((e) => {
    console.error('Fatal test error:', e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
