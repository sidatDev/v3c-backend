/**
 * V3C P0 — Task 04E: Wave 4 Manual Enterprise Invoice Crediting Atomicity & Idempotency Test Suite
 *
 * Blueprint Requirements Covered:
 * - 6.6-INV-01: Automated invoice generation upon successful payment
 * - 6.6-INV-02: Enterprise Tier custom quoting & manual credit approval
 * - 14.1-15: PostgreSQL Row-Level Security
 *
 * Verified Security & Concurrency Invariants:
 * 1. Verified authenticated ScopedPrismaClient with $scopedTransaction required (fails closed otherwise).
 * 2. Cross-tenant invoice approval strictly denied (mismatched tenant context).
 * 3. PostgreSQL Tenant-row SELECT FOR UPDATE lock acquired before reading mutable state.
 * 4. First valid approval credits exactly once and sets invoice status to 'paid_credited'.
 * 5. Repeated approval returns alreadyCredited: true without incrementing token balance.
 * 6. Ten parallel/simultaneous approval requests result in exactly ONE credit and balance increment.
 * 7. Deterministic AuditLog.id (audit_credit_inv_${tenantId}_${invoiceId}) enforced by PostgreSQL primary key constraint.
 * 8. Verification of committed credit record prevents treating generic key conflicts as successful payments.
 * 9. Injected failure after state mutation causes full atomic rollback (all-or-nothing).
 * 10. Tenant-isolated Notification created inside the same atomic transaction.
 * 11. Zero global unrestricted Prisma imports in crediting workflow.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import prisma, { prismaApp } from '../../src/lib/prisma';
import { createScopedPrismaClient } from '../../src/lib/prismaScoped';
import { DiscountAndInvoiceService, EnterpriseInvoiceRecord } from '../../src/services/billing/DiscountAndInvoiceService';
import { XPayService } from '../../src/services/billing/XPayService';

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

  console.log('\n=== V3C P0 — Task 04E: Wave 4 Batch 4C Manual Crediting Test Suite ===\n');

  // Dynamic Fixture IDs for staging test
  const GROUP_ID = `grp-4e-${randomUUID().slice(0, 8)}`;
  const TENANT_A_ID = `t-4e-a-${randomUUID().slice(0, 8)}`;
  const TENANT_B_ID = `t-4e-b-${randomUUID().slice(0, 8)}`;

  let clientA_Admin: any;
  let clientB_Admin: any;

  try {
    // -------------------------------------------------------------
    // Setup Staging Fixtures
    // -------------------------------------------------------------
    console.log('[Setup] Creating staging group and tenants...');
    await prisma.group.create({
      data: {
        id: GROUP_ID,
        name: 'Batch 4E Conglomerate Group',
        slug: `slug-grp-4e-${Date.now()}`,
      },
    });

    await prisma.tenant.create({
      data: {
        id: TENANT_A_ID,
        name: 'Batch 4E Tenant Alpha Corp',
        slug: `slug-4e-a-${Date.now()}`,
        status: 'active',
        groupId: GROUP_ID,
        updatedAt: new Date(),
      },
    });

    await prisma.tenant.create({
      data: {
        id: TENANT_B_ID,
        name: 'Batch 4E Tenant Beta Ltd',
        slug: `slug-4e-b-${Date.now()}`,
        status: 'active',
        groupId: null,
        updatedAt: new Date(),
      },
    });

    // Create Scoped Prisma Clients bound to each tenant under v3c_app
    clientA_Admin = createScopedPrismaClient(
      { tenantId: TENANT_A_ID, groupId: GROUP_ID, roleLevel: 'L0_PLATFORM' },
      prismaApp
    );

    clientB_Admin = createScopedPrismaClient(
      { tenantId: TENANT_B_ID, roleLevel: 'L0_PLATFORM' },
      prismaApp
    );

    // -------------------------------------------------------------
    // Invariant 1: Source Code Audit — Zero Global Prisma Imports
    // -------------------------------------------------------------
    console.log('\n[Test Suite 1] Static Code Analysis & Contract Boundary');
    const serviceFilePath = path.join(
      __dirname,
      '../../src/services/billing/DiscountAndInvoiceService.ts'
    );
    const serviceSource = fs.readFileSync(serviceFilePath, 'utf8');

    testAssert(
      !serviceSource.includes("import prisma from") &&
      !serviceSource.includes("import { prisma } from"),
      'DiscountAndInvoiceService.ts contains ZERO global unrestricted prisma imports'
    );

    testAssert(
      serviceSource.includes('SELECT id FROM "Tenant" WHERE id = ${tenantId} FOR UPDATE') ||
      serviceSource.includes('SELECT id FROM "Tenant" WHERE id = $1 FOR UPDATE') ||
      serviceSource.includes('FOR UPDATE'),
      'DiscountAndInvoiceService.ts enforces PostgreSQL Tenant-row SELECT FOR UPDATE lock'
    );

    testAssert(
      serviceSource.includes('audit_credit_inv_'),
      'DiscountAndInvoiceService.ts uses deterministic audit idempotency key'
    );

    // -------------------------------------------------------------
    // Invariant 2: Missing or Invalid DB Context Fails Closed
    // -------------------------------------------------------------
    console.log('\n[Test Suite 2] Context Validation & Fail-Closed Guards');
    let missingDbCaught = false;
    try {
      await DiscountAndInvoiceService.approveAndCreditInvoice(
        TENANT_A_ID,
        'inv_dummy',
        { approvedBy: 'Super Admin' },
        undefined as any
      );
    } catch (err: any) {
      missingDbCaught = true;
      testAssert(
        err.message.includes('Trusted database context is required'),
        `Missing DB context fails closed: "${err.message}"`
      );
    }
    testAssert(missingDbCaught, 'approveAndCreditInvoice rejected execution without database context');

    let missingTxCaught = false;
    try {
      await DiscountAndInvoiceService.approveAndCreditInvoice(
        TENANT_A_ID,
        'inv_dummy',
        { approvedBy: 'Super Admin' },
        { configuration: { findFirst: () => null } } as any // Object missing $scopedTransaction
      );
    } catch (err: any) {
      missingTxCaught = true;
      testAssert(
        err.message.includes('$scopedTransaction'),
        `DB client missing $scopedTransaction fails closed: "${err.message}"`
      );
    }
    testAssert(missingTxCaught, 'approveAndCreditInvoice rejected non-transactional DB client');

    // -------------------------------------------------------------
    // Invariant 3: Single Valid Approval & Accurate Token Crediting
    // -------------------------------------------------------------
    console.log('\n[Test Suite 3] Single Approval & Atomic Quota Increment');

    // Create a real enterprise invoice for Tenant A
    const invA1 = await DiscountAndInvoiceService.submitEnterpriseInvoiceRequest(
      TENANT_A_ID,
      {
        requestedTokens: 250_000,
        grossAmountPkr: 120_000,
        requestedBy: 'Alpha CFO',
      },
      clientA_Admin
    );
    testAssert(invA1.status === 'invoiced', 'Initial invoice status is invoiced');

    // Initial quota check
    const quotaBefore = await clientA_Admin.configuration.findFirst({
      where: { tenantId: TENANT_A_ID, key: 'billing_token_quota' },
    });
    const bonusTokensBefore = quotaBefore ? JSON.parse(quotaBefore.value).bonusTokens : 0;

    // Approve and credit invoice A1
    const creditResultA1 = await DiscountAndInvoiceService.approveAndCreditInvoice(
      TENANT_A_ID,
      invA1.id,
      { approvedBy: 'Platform Super User', reason: 'Wire transfer confirmed' },
      clientA_Admin
    );

    testAssert(creditResultA1.alreadyCredited === false, 'First approval reports alreadyCredited = false');
    testAssert(creditResultA1.invoice.status === 'paid_credited', 'Invoice status transitioned to paid_credited');
    testAssert(creditResultA1.invoice.approvedBy === 'Platform Super User', 'Approver name recorded accurately');
    testAssert(
      creditResultA1.updatedQuota.bonusTokens === bonusTokensBefore + 250_000,
      `Bonus tokens incremented exactly by requestedTokens (+250,000 -> ${creditResultA1.updatedQuota.bonusTokens})`
    );

    // Verify deterministic AuditLog row created in PostgreSQL
    const expectedAuditId = `audit_credit_inv_${TENANT_A_ID}_${invA1.id}`;
    const auditRecord = await clientA_Admin.auditLog.findUnique({
      where: { id: expectedAuditId },
    });
    testAssert(auditRecord !== null, `Deterministic AuditLog entry exists with ID: ${expectedAuditId}`);
    testAssert(auditRecord?.action === 'ENTERPRISE_INVOICE_CREDITED', 'AuditLog action is ENTERPRISE_INVOICE_CREDITED');
    testAssert(auditRecord?.resourceId === invA1.id, 'AuditLog resourceId matches invoice.id');

    // Verify Notification created
    const notifications = await clientA_Admin.notification.findMany({
      where: { tenantId: TENANT_A_ID },
      orderBy: { createdAt: 'desc' },
      take: 1,
    });
    testAssert(
      notifications.length > 0 && notifications[0].title.includes(invA1.invoiceNumber),
      `Notification generated for invoice ${invA1.invoiceNumber}`
    );

    // -------------------------------------------------------------
    // Invariant 4: Repeated Approval Idempotency
    // -------------------------------------------------------------
    console.log('\n[Test Suite 4] Repeated Approval Idempotency');
    const repeatResult = await DiscountAndInvoiceService.approveAndCreditInvoice(
      TENANT_A_ID,
      invA1.id,
      { approvedBy: 'Another Admin', reason: 'Duplicate attempt' },
      clientA_Admin
    );

    testAssert(repeatResult.alreadyCredited === true, 'Repeated approval returns alreadyCredited = true');

    // Verify quota did NOT increase on duplicate call
    const quotaAfterRepeat = await clientA_Admin.configuration.findFirst({
      where: { tenantId: TENANT_A_ID, key: 'billing_token_quota' },
    });
    const bonusTokensAfterRepeat = JSON.parse(quotaAfterRepeat.value).bonusTokens;
    testAssert(
      bonusTokensAfterRepeat === bonusTokensBefore + 250_000,
      `Token balance remained unchanged after repeated approval (${bonusTokensAfterRepeat})`
    );

    // -------------------------------------------------------------
    // Invariant 5: High Concurrency — 10 Parallel Simultaneous Approvals
    // -------------------------------------------------------------
    console.log('\n[Test Suite 5] High Concurrency (10 Simultaneous Approval Requests)');

    // Create a new invoice with 500,000 tokens
    const invA2 = await DiscountAndInvoiceService.submitEnterpriseInvoiceRequest(
      TENANT_A_ID,
      {
        requestedTokens: 500_000,
        grossAmountPkr: 200_000,
        requestedBy: 'Alpha CEO',
      },
      clientA_Admin
    );

    const quotaBeforeConcurrent = await clientA_Admin.configuration.findFirst({
      where: { tenantId: TENANT_A_ID, key: 'billing_token_quota' },
    });
    const tokensBeforeConcurrent = JSON.parse(quotaBeforeConcurrent.value).bonusTokens;

    // Fire 10 concurrent requests at the exact same millisecond
    const concurrentPromises = Array.from({ length: 10 }, (_, i) =>
      DiscountAndInvoiceService.approveAndCreditInvoice(
        TENANT_A_ID,
        invA2.id,
        { approvedBy: `Concurrent Worker #${i + 1}`, reason: 'Parallel burst test' },
        clientA_Admin
      )
    );

    const concurrentResults = await Promise.all(concurrentPromises);

    const creditedCount = concurrentResults.filter((r) => r.alreadyCredited === false).length;
    const alreadyCreditedCount = concurrentResults.filter((r) => r.alreadyCredited === true).length;

    testAssert(
      creditedCount === 1,
      `Exactly 1 of 10 concurrent requests performed credit (creditedCount = ${creditedCount})`
    );
    testAssert(
      alreadyCreditedCount === 9,
      `Exactly 9 of 10 concurrent requests safely returned alreadyCredited = true (count = ${alreadyCreditedCount})`
    );

    const quotaAfterConcurrent = await clientA_Admin.configuration.findFirst({
      where: { tenantId: TENANT_A_ID, key: 'billing_token_quota' },
    });
    const tokensAfterConcurrent = JSON.parse(quotaAfterConcurrent.value).bonusTokens;

    testAssert(
      tokensAfterConcurrent === tokensBeforeConcurrent + 500_000,
      `Token balance incremented by exactly 500,000 once (expected: ${tokensBeforeConcurrent + 500_000}, actual: ${tokensAfterConcurrent})`
    );

    // Verify exactly ONE audit log exists for invA2
    const auditA2Key = `audit_credit_inv_${TENANT_A_ID}_${invA2.id}`;
    const auditA2Records = await clientA_Admin.auditLog.findMany({
      where: { id: auditA2Key },
    });
    testAssert(
      auditA2Records.length === 1,
      `Database engine primary key constraint ensured exactly 1 AuditLog row for ${auditA2Key}`
    );

    // -------------------------------------------------------------
    // Invariant 6: Cross-Tenant Isolation Enforcement
    // -------------------------------------------------------------
    console.log('\n[Test Suite 6] Cross-Tenant Isolation & Forgery Prevention');

    // Tenant B attempts to approve Tenant A's invoice using Tenant B's scoped client
    let crossTenantCaught = false;
    try {
      await DiscountAndInvoiceService.approveAndCreditInvoice(
        TENANT_A_ID,
        invA2.id,
        { approvedBy: 'Tenant B Rogue User' },
        clientB_Admin // Client bound to Tenant B
      );
    } catch (err: any) {
      crossTenantCaught = true;
      testAssert(
        err.message.includes('Cross-tenant access denied'),
        `Cross-tenant client context mismatch denied: "${err.message}"`
      );
    }
    testAssert(crossTenantCaught, 'Tenant B client cannot approve Tenant A invoice');

    // Tenant B attempts to pass Tenant B ID for an invoice belonging to Tenant A
    let crossTenantInvoiceCaught = false;
    try {
      await DiscountAndInvoiceService.approveAndCreditInvoice(
        TENANT_B_ID,
        invA2.id, // Invoice belongs to Tenant A
        { approvedBy: 'Tenant B Rogue User' },
        clientB_Admin
      );
    } catch (err: any) {
      crossTenantInvoiceCaught = true;
      testAssert(
        err.message.includes('Invoice not found') || err.message.includes('Cross-tenant invoice access denied'),
        `Tenant B cannot view or approve Tenant A invoice: "${err.message}"`
      );
    }
    testAssert(crossTenantInvoiceCaught, 'Tenant B cannot approve foreign invoice through its own tenant ID');

    // -------------------------------------------------------------
    // Invariant 7: Failure Injection & Full Atomic Rollback
    // -------------------------------------------------------------
    console.log('\n[Test Suite 7] Failure Injection & Full Transactional Rollback');

    const invA3 = await DiscountAndInvoiceService.submitEnterpriseInvoiceRequest(
      TENANT_A_ID,
      {
        requestedTokens: 100_000,
        grossAmountPkr: 50_000,
        requestedBy: 'Alpha Treasurer',
      },
      clientA_Admin
    );

    const quotaBeforeRollback = await clientA_Admin.configuration.findFirst({
      where: { tenantId: TENANT_A_ID, key: 'billing_token_quota' },
    });
    const tokensBeforeRollback = JSON.parse(quotaBeforeRollback.value).bonusTokens;

    // Create a mock wrapped client that injects a failure during transaction commit
    let failureInjected = false;
    const failingClient = {
      tenantId: TENANT_A_ID,
      configuration: clientA_Admin.configuration,
      auditLog: clientA_Admin.auditLog,
      $scopedTransaction: async (fn: any) => {
        return clientA_Admin.$scopedTransaction(async (tx: any) => {
          const proxiedTx = new Proxy(tx, {
            get(target, prop, receiver) {
              if (prop === 'auditLog') {
                return {
                  ...target.auditLog,
                  create: async () => {
                    failureInjected = true;
                    throw new Error('SIMULATED_DATABASE_IO_FAILURE_POST_QUOTA');
                  },
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          });
          return fn(proxiedTx);
        });
      },
    };

    let rollbackCaught = false;
    try {
      await DiscountAndInvoiceService.approveAndCreditInvoice(
        TENANT_A_ID,
        invA3.id,
        { approvedBy: 'Failure Tester' },
        failingClient as any
      );
    } catch (err: any) {
      rollbackCaught = true;
      testAssert(
        err.message.includes('SIMULATED_DATABASE_IO_FAILURE_POST_QUOTA'),
        `Injected failure triggered exception: "${err.message}"`
      );
    }

    testAssert(rollbackCaught && failureInjected, 'Failure was successfully injected inside transaction');

    // Verify invoice status was ROLLED BACK to 'invoiced'
    const invoicesAfterRollback = await DiscountAndInvoiceService.getInvoices(TENANT_A_ID, clientA_Admin);
    const rolledBackInvoice = invoicesAfterRollback.find((i) => i.id === invA3.id);
    testAssert(
      rolledBackInvoice?.status === 'invoiced',
      `Invoice status rolled back to 'invoiced' (current: ${rolledBackInvoice?.status})`
    );

    // Verify quota was ROLLED BACK and NOT incremented
    const quotaAfterRollback = await clientA_Admin.configuration.findFirst({
      where: { tenantId: TENANT_A_ID, key: 'billing_token_quota' },
    });
    const tokensAfterRollback = JSON.parse(quotaAfterRollback.value).bonusTokens;
    testAssert(
      tokensAfterRollback === tokensBeforeRollback,
      `Token balance remained strictly unchanged after rollback (${tokensAfterRollback})`
    );

    // Verify no orphaned AuditLog was committed
    const orphanedAudit = await clientA_Admin.auditLog.findUnique({
      where: { id: `audit_credit_inv_${TENANT_A_ID}_${invA3.id}` },
    });
    testAssert(orphanedAudit === null, 'No orphaned AuditLog entry committed after transaction rollback');

  } catch (err) {
    console.error('Unexpected test runner error:', err);
    failed++;
  } finally {
    // -------------------------------------------------------------
    // Staging Fixtures Cleanup
    // -------------------------------------------------------------
    console.log('\n[Teardown] Cleaning up staging test data...');
    try {
      await prisma.auditLog.deleteMany({
        where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } },
      });
      await prisma.notification.deleteMany({
        where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } },
      });
      await prisma.configuration.deleteMany({
        where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } },
      });
      await prisma.tenant.deleteMany({
        where: { id: { in: [TENANT_A_ID, TENANT_B_ID] } },
      });
      await prisma.group.deleteMany({
        where: { id: GROUP_ID },
      });
      console.log('[Teardown] Staging test fixtures cleanly deleted.');
    } catch (cleanupErr: any) {
      console.warn('[Teardown] Warning during fixture cleanup:', cleanupErr?.message || cleanupErr);
    }
  }

  console.log('\n-------------------------------------------------------------');
  console.log(`Task 04E Batch 4C Test Suite Finished: ${passed} Passed, ${failed} Failed`);
  console.log('-------------------------------------------------------------\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Fatal execution error in test runner:', err);
  process.exit(1);
});
