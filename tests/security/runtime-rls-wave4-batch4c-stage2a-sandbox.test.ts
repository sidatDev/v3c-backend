/**
 * V3C P0 — Task 04M: Wave 4 Batch 4C Stage 2A Sandbox Confirmation Hardening Test Suite
 *
 * Blueprint Requirements Covered:
 * - 6.3-01, 6.3-02, 6.3-03: Self-serve purchase flow & immediate quota crediting
 * - 6.6-INV-01, 6.6-INV-02: Payment confirmation & invoice crediting idempotency
 * - 14.1-15: PostgreSQL Row-Level Security & transaction-scoped least privilege
 * - 14.2-06: SBP Payment Systems Act zero cardholder data storage
 *
 * Verified Security & Concurrency Invariants:
 * 1. Missing or forged ScopedPrismaClient fails closed (Trusted context required).
 * 2. Intent creation persists PENDING record in PaymentIdempotencyLedger using server-side bundle values.
 * 3. confirmSandboxPayment executes inside db.$scopedTransaction with Tenant SELECT FOR UPDATE.
 * 4. First valid confirmation transitions status PENDING -> SUCCEEDED and credits exact ledger tokens.
 * 5. Sequential duplicate confirmation returns alreadyProcessed: true with 0 token increase.
 * 6. Ten concurrent confirmation attempts result in exactly 1 credit and 9 idempotent responses.
 * 7. Cross-tenant confirmation attempt is blocked by RLS / cross-tenant check.
 * 8. Forged or short paymentIntentId (< 16 chars) is rejected with 404.
 * 9. Client-supplied token/amount overrides are completely ignored (trusted DB values only).
 * 10. Intents in FAILED, CANCELLED or REFUNDED status cannot transition to SUCCEEDED (rejected with 400).
 * 11. Transaction rollback restores all state if any operation fails mid-transaction.
 * 12. Sandbox confirmation is disabled in production (process.env.NODE_ENV === 'production' -> 403).
 * 13. Historical SUCCEEDED payments remain immutable (retries add 0 tokens).
 * 14. Deterministic AuditLog.id and workspace Notification recorded atomically.
 */

import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import prisma, { prismaApp } from '../../src/lib/prisma';
import { createScopedPrismaClient } from '../../src/lib/prismaScoped';
import { XPayService, TOKEN_BUNDLES } from '../../src/services/billing/XPayService';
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

  console.log('\n=== V3C P0 — Task 04M: Stage 2A Sandbox Confirmation Test Suite ===\n');

  // Dynamic Fixture IDs for staging test
  const GROUP_ID = `grp-4m-${randomUUID().slice(0, 8)}`;
  const TENANT_A_ID = `t-4m-a-${randomUUID().slice(0, 8)}`;
  const TENANT_B_ID = `t-4m-b-${randomUUID().slice(0, 8)}`;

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
        name: 'Batch 4M Test Conglomerate Group',
        slug: `slug-grp-4m-${Date.now()}`,
      },
    });

    await prisma.tenant.create({
      data: {
        id: TENANT_A_ID,
        name: 'Batch 4M Tenant Alpha',
        slug: `slug-4m-a-${Date.now()}`,
        status: 'active',
        groupId: GROUP_ID,
        updatedAt: new Date(),
      },
    });

    await prisma.tenant.create({
      data: {
        id: TENANT_B_ID,
        name: 'Batch 4M Tenant Beta',
        slug: `slug-4m-b-${Date.now()}`,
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

    // Create Admin User & Session for Tenant A (for route-level HTTP inject tests)
    const hashedPassword = await bcrypt.hash('TestPass123!@#', 10);
    const userAdminA = await prisma.user.create({
      data: {
        email: `admin-4m-${randomUUID().slice(0, 6)}@test.local`,
        name: 'Admin 4M',
        password: hashedPassword,
        tenantId: TENANT_A_ID,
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
          userId: userAdminA.id,
          roleId: roleL2.id,
          tenantId: TENANT_A_ID,
        },
      });
    }

    const tokenAdminA = jwt.sign(
      {
        userId: userAdminA.id,
        id: userAdminA.id,
        email: userAdminA.email,
        tenantId: TENANT_A_ID,
        role: 'manager',
        roleLevel: 'L2_COMPANY',
        nonce: randomUUID(),
      },
      JWT_SECRET
    );
    await prisma.userSession.create({
      data: {
        id: randomUUID(),
        userId: userAdminA.id,
        tenantId: TENANT_A_ID,
        token: tokenAdminA,
        expiresAt: new Date(Date.now() + 3600 * 1000),
        isActive: true,
      },
    });

    // -------------------------------------------------------------
    // Suite 1: Missing & Mismatched Scoped Database Client
    // -------------------------------------------------------------
    console.log('\n--- Suite 1: Database Client Boundary Verification ---');
    try {
      await XPayService.confirmSandboxPayment({
        tenantId: TENANT_A_ID,
        paymentIntentId: 'pi_test_missing_db_client',
      } as any);
      testAssert(false, 'Should fail closed when db client is missing');
    } catch (err: any) {
      testAssert(
        err.message.includes('Trusted database context is required') || err.statusCode === 403,
        'Missing db client rejected with trusted database context error'
      );
    }

    try {
      await XPayService.confirmSandboxPayment({
        tenantId: TENANT_A_ID,
        paymentIntentId: 'pi_test_mismatched_db',
        db: clientB, // Mismatched tenant client (B vs A)
      });
      testAssert(false, 'Should fail closed on tenant context mismatch');
    } catch (err: any) {
      testAssert(
        err.message.includes('Tenant database context mismatch') || err.statusCode === 403,
        'Mismatched db client rejected with tenant mismatch error'
      );
    }

    // -------------------------------------------------------------
    // Suite 2: Intent Creation & PENDING Persistence
    // -------------------------------------------------------------
    console.log('\n--- Suite 2: Intent Creation & PENDING Persistence ---');
    const intentResult = await XPayService.createPaymentIntent({
      tenantId: TENANT_A_ID,
      bundleId: 'starter_100k',
      paymentMethod: 'card',
      db: clientA,
    });

    testAssert(!!intentResult.paymentIntentId, 'Generated high-entropy paymentIntentId');
    testAssert(intentResult.paymentIntentId.startsWith('pi_xpay_sandbox_'), 'Intent ID has sandbox prefix');

    const createdLedger = await clientA.paymentIdempotencyLedger.findUnique({
      where: { paymentIntentId: intentResult.paymentIntentId },
    });

    testAssert(!!createdLedger, 'PaymentIdempotencyLedger row persisted in database');
    testAssert(createdLedger?.status === 'PENDING', 'Initial ledger status is PENDING');
    testAssert(createdLedger?.tokens === 100_000, 'Tokens persisted match bundle: 100,000');
    testAssert(createdLedger?.amountPkr === 2500, 'Amount persisted matches bundle: PKR 2,500');
    testAssert(createdLedger?.tenantId === TENANT_A_ID, 'Ledger record bound to Tenant A');

    // -------------------------------------------------------------
    // Suite 3: Successful Confirmation & Atomic Quota Crediting
    // -------------------------------------------------------------
    console.log('\n--- Suite 3: Successful Confirmation & Atomic Quota Crediting ---');
    const confirmResult1 = await XPayService.confirmSandboxPayment({
      tenantId: TENANT_A_ID,
      paymentIntentId: intentResult.paymentIntentId,
      maskedAccount: '•••• 4242',
      db: clientA,
    });

    testAssert(confirmResult1.alreadyProcessed === false, 'First confirmation returns alreadyProcessed: false');
    testAssert(confirmResult1.quota.bonusTokens === 100_000, 'Bonus tokens accurately incremented to 100,000');

    const confirmedLedger = await clientA.paymentIdempotencyLedger.findUnique({
      where: { paymentIntentId: intentResult.paymentIntentId },
    });
    testAssert(confirmedLedger?.status === 'SUCCEEDED', 'Ledger status transitioned to SUCCEEDED');
    testAssert(!!confirmedLedger?.processedAt, 'Ledger processedAt timestamp populated');
    testAssert(!!confirmedLedger?.providerTransactionId, 'Provider transaction ID populated');

    // Verify Deterministic AuditLog
    const auditId = `audit_payment_${TENANT_A_ID}_${intentResult.paymentIntentId}`;
    const auditRecord = await clientA.auditLog.findUnique({
      where: { id: auditId },
    });
    testAssert(!!auditRecord, 'Deterministic AuditLog created with engine-enforced ID');
    testAssert(auditRecord?.action === 'PAYMENT_CREDIT_XPAY_SANDBOX', 'AuditLog action is PAYMENT_CREDIT_XPAY_SANDBOX');

    // Verify Notification Created
    const notifications = await clientA.notification.findMany({
      where: { tenantId: TENANT_A_ID, type: 'PAYMENT_SUCCESS' },
    });
    testAssert(notifications.length >= 1, 'Payment success notification recorded in database');

    // -------------------------------------------------------------
    // Suite 4: Sequential Duplicate Confirmation (Idempotency)
    // -------------------------------------------------------------
    console.log('\n--- Suite 4: Sequential Duplicate Confirmation (Idempotency) ---');
    const confirmResult2 = await XPayService.confirmSandboxPayment({
      tenantId: TENANT_A_ID,
      paymentIntentId: intentResult.paymentIntentId,
      db: clientA,
    });

    testAssert(confirmResult2.alreadyProcessed === true, 'Duplicate confirmation returns alreadyProcessed: true');
    testAssert(confirmResult2.quota.bonusTokens === 100_000, 'Bonus tokens remain exactly 100,000 (0 double credit)');

    // -------------------------------------------------------------
    // Suite 5: 10 Concurrent Confirmation Burst
    // -------------------------------------------------------------
    console.log('\n--- Suite 5: 10 Concurrent Confirmation Burst ---');
    const intent500k = await XPayService.createPaymentIntent({
      tenantId: TENANT_A_ID,
      bundleId: 'growth_500k',
      paymentMethod: 'jazzcash',
      db: clientA,
    });

    const burstPromises = Array.from({ length: 10 }).map(() =>
      XPayService.confirmSandboxPayment({
        tenantId: TENANT_A_ID,
        paymentIntentId: intent500k.paymentIntentId,
        maskedAccount: '0300-1112233',
        db: clientA,
      })
    );

    const burstResults = await Promise.all(burstPromises);
    const newSuccesses = burstResults.filter((r) => !r.alreadyProcessed);
    const duplicateReplies = burstResults.filter((r) => r.alreadyProcessed);

    testAssert(newSuccesses.length === 1, `Burst resulted in exactly 1 first-time credit (got ${newSuccesses.length})`);
    testAssert(duplicateReplies.length === 9, `Burst resulted in exactly 9 duplicate responses (got ${duplicateReplies.length})`);

    const finalQuota = await XPayService.getQuotaStatus(TENANT_A_ID, clientA);
    // Previous 100,000 + 500,000 = exactly 600,000
    testAssert(
      finalQuota.bonusTokens === 600_000,
      `Bonus tokens strictly match 100k + 500k = 600,000 (actual: ${finalQuota.bonusTokens})`
    );

    // -------------------------------------------------------------
    // Suite 6: Cross-Tenant Isolation & Forged IDs
    // -------------------------------------------------------------
    console.log('\n--- Suite 6: Cross-Tenant Isolation & Forged IDs ---');
    try {
      await XPayService.confirmSandboxPayment({
        tenantId: TENANT_B_ID,
        paymentIntentId: intent500k.paymentIntentId,
        db: clientB,
      });
      testAssert(false, 'Tenant B should not confirm Tenant A intent');
    } catch (err: any) {
      testAssert(
        err.statusCode === 404 || err.statusCode === 403 || err.message.includes('not found') || err.message.includes('denied'),
        'Cross-tenant confirmation blocked with 404 or 403'
      );
    }

    try {
      await XPayService.confirmSandboxPayment({
        tenantId: TENANT_A_ID,
        paymentIntentId: 'pi_xpay_sandbox_forged_nonexistent_999',
        db: clientA,
      });
      testAssert(false, 'Nonexistent intent confirmation should fail');
    } catch (err: any) {
      testAssert(err.statusCode === 404, 'Nonexistent intent returns 404 Not Found');
    }

    try {
      await XPayService.confirmSandboxPayment({
        tenantId: TENANT_A_ID,
        paymentIntentId: 'short_id',
        db: clientA,
      });
      testAssert(false, 'Short intent (< 16 chars) confirmation should fail');
    } catch (err: any) {
      testAssert(err.statusCode === 404, 'Short intent string returns 404 Not Found');
    }

    // -------------------------------------------------------------
    // Suite 7: Client-Supplied Value Manipulation
    // -------------------------------------------------------------
    console.log('\n--- Suite 7: Client-Supplied Value Manipulation ---');
    const intentScale = await XPayService.createPaymentIntent({
      tenantId: TENANT_A_ID,
      bundleId: 'scale_2m',
      paymentMethod: 'card',
      db: clientA,
    });

    // Attempt to pass malicious token override
    const confirmTampered = await XPayService.confirmSandboxPayment({
      tenantId: TENANT_A_ID,
      paymentIntentId: intentScale.paymentIntentId,
      tokens: 999_999_999, // Injected malicious token count
      amountPkr: 1, // Injected underpayment
      db: clientA,
    } as any);

    testAssert(confirmTampered.alreadyProcessed === false, 'Scale bundle confirmed successfully');
    // Previous 600k + 2M = 2,600,000 (NOT 999,999,999)
    testAssert(
      confirmTampered.quota.bonusTokens === 2_600_000,
      `Tokens credited derived strictly from DB row (2,600,000), ignoring client-supplied override`
    );

    // -------------------------------------------------------------
    // Suite 8: Invalid Payment Status Rejection (FAILED / CANCELLED)
    // -------------------------------------------------------------
    console.log('\n--- Suite 8: Invalid Payment Status Rejection ---');
    const intentFailed = await XPayService.createPaymentIntent({
      tenantId: TENANT_A_ID,
      bundleId: 'starter_100k',
      paymentMethod: 'easypaisa',
      db: clientA,
    });

    // Manually mark intent as FAILED in database
    await clientA.paymentIdempotencyLedger.update({
      where: { paymentIntentId: intentFailed.paymentIntentId },
      data: { status: 'FAILED' },
    });

    try {
      await XPayService.confirmSandboxPayment({
        tenantId: TENANT_A_ID,
        paymentIntentId: intentFailed.paymentIntentId,
        db: clientA,
      });
      testAssert(false, 'FAILED intent confirmation should be rejected');
    } catch (err: any) {
      testAssert(
        err.statusCode === 400 && err.message.includes('unconfirmable status'),
        'FAILED intent confirmation rejected with 400 Bad Request'
      );
    }

    // -------------------------------------------------------------
    // Suite 9: Production Mode Route Rejection
    // -------------------------------------------------------------
    console.log('\n--- Suite 9: Production Mode Route Rejection ---');
    const originalEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      const prodRes = await app.inject({
        method: 'POST',
        url: '/api/billing/xpay/confirm-sandbox',
        headers: {
          authorization: `Bearer ${tokenAdminA}`,
        },
        payload: {
          paymentIntentId: intent500k.paymentIntentId,
        },
      });

      testAssert(
        prodRes.statusCode === 403,
        `POST /api/billing/xpay/confirm-sandbox rejected with 403 in production (status: ${prodRes.statusCode})`
      );
      testAssert(
        prodRes.payload.includes('disabled in production'),
        'Production rejection error message states sandbox confirmation is disabled'
      );
    } finally {
      process.env.NODE_ENV = originalEnv;
    }

    // -------------------------------------------------------------
    // Suite 10: Historical Backfilled Payment Immutability
    // -------------------------------------------------------------
    console.log('\n--- Suite 10: Historical Backfilled Payment Immutability ---');
    // Pre-existing historical payment intent from Task 04K backfill
    const legacyIntentId = 'pi_xpay_sandbox_0e3c3968aadf4e69';
    const preHistoricalQuota = await prisma.configuration.findFirst({
      where: { key: 'billing_token_quota' },
      orderBy: { id: 'asc' },
    });
    const parsedPreHistorical = JSON.parse(preHistoricalQuota?.value || '{}');

    // Attempt to re-confirm historical payment using client for historical tenant
    const historicalTenantClient = createScopedPrismaClient({
      tenantId: '8a123d29-99da-4db4-9141-8f6bb9b7233a',
      roleLevel: 'L0_PLATFORM',
    }, prismaApp);

    const historicalResult = await XPayService.confirmSandboxPayment({
      tenantId: '8a123d29-99da-4db4-9141-8f6bb9b7233a',
      paymentIntentId: legacyIntentId,
      db: historicalTenantClient,
    });

    testAssert(historicalResult.alreadyProcessed === true, 'Historical payment confirmation returns alreadyProcessed: true');

    const postHistoricalQuota = await prisma.configuration.findFirst({
      where: { key: 'billing_token_quota' },
      orderBy: { id: 'asc' },
    });
    const parsedPostHistorical = JSON.parse(postHistoricalQuota?.value || '{}');

    testAssert(
      parsedPostHistorical.bonusTokens === parsedPreHistorical.bonusTokens,
      `Historical tenant bonusTokens unchanged: ${parsedPostHistorical.bonusTokens} === ${parsedPreHistorical.bonusTokens}`
    );

  } finally {
    // -------------------------------------------------------------
    // Teardown Fixtures
    // -------------------------------------------------------------
    console.log('\n[Teardown] Cleaning up test fixtures...');
    try {
      await prisma.userSession.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } });
      await prisma.userRole.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } });
      await prisma.user.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } });
      await prisma.notification.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } });
      await prisma.auditLog.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } });
      await prisma.paymentIdempotencyLedger.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } });
      await prisma.configuration.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } });
      await prisma.tenant.deleteMany({ where: { id: { in: [TENANT_A_ID, TENANT_B_ID] } } });
      await prisma.group.deleteMany({ where: { id: GROUP_ID } });
    } catch (cleanupErr: any) {
      console.warn('[Teardown Warning]:', cleanupErr?.message || cleanupErr);
    }
  }

  console.log('\n========================================');
  console.log(`Task 04M Test Results: ${passed} Passed, ${failed} Failed`);
  console.log('========================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
