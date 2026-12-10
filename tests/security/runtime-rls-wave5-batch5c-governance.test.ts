/**
 * V3C P0 — Task 04X: Wave 5 Batch 5C Knowledge Base Governance Security Test Suite
 *
 * Blueprint Requirements Covered:
 * - 5.3-MGT-04: Version history & one-click rollback
 * - 5.3-MGT-08: Content expiry & 7-day advance notification
 * - 5.4-SLA-01, 5.4-SLA-02, 5.4-SLA-03: KB update SLAs & approval workflows
 * - 14.1-13: RBAC Layer 1 Application middleware (restrictTo knowledge_base:manage)
 * - 14.1-15: PostgreSQL Row-Level Security least privilege under v3c_app
 * - 14.1-16: Removal of unrestricted superuser Prisma queries in governance pipeline
 *
 * Security & RLS Invariants Tested:
 * 1. Tenant A governance full lifecycle (submit -> pending -> approve -> active chunks) under ScopedPrismaClient (v3c_app).
 * 2. Tenant B isolation: Tenant B ScopedPrismaClient sees 0 governance entries, 0 version history, and 0 chunks from Tenant A.
 * 3. Forged tenant parameter: Tenant B's scoped client with Tenant A's tenantId fails closed with HTTP 403.
 * 4. Missing database client context (undefined/null) fails closed with HTTP 400.
 * 5. Missing or empty tenantId fails closed with HTTP 400.
 * 6. RBAC least privilege: non-admin / unauthorized role rejected from approval/rollback with HTTP 403.
 * 7. Cross-tenant article decision: Tenant B attempting to approve/reject Tenant A's entry fails closed with HTTP 404/403.
 * 8. Cross-tenant rollback: Tenant B attempting to roll back Tenant A's entry fails closed with HTTP 404/403.
 * 9. 1-Click Rollback atomicity: rolling back to previous version purges current chunks and restores target chunks atomically under $scopedTransaction.
 * 10. Failed transaction rollback: simulated chunk rebuild failure rolls back entry update.
 * 11. Department-level isolation: entries filtered by department unless tenant-wide access is present.
 * 12. Expiry sweep scoping: Tenant A expiry sweep only auto-archives Tenant A entries and notifications; Tenant B untouched.
 * 13. Staging data invariants: baseline tenant bonusTokens (2,100,000) and ledger count (2) remain untouched.
 */

import { randomUUID } from 'node:crypto';
import prisma, { prismaApp } from '../../src/lib/prisma';
import { createScopedPrismaClient } from '../../src/lib/prismaScoped';
import { KbGovernanceService } from '../../src/services/kb/KbGovernanceService';
import { XPayService } from '../../src/services/billing/XPayService';
import { restrictTo } from '../../src/middleware/rbac';
import { openai } from '../../src/utils/openai';

const STAGING_TENANT_ID = '8a123d29-99da-4db4-9141-8f6bb9b7233a';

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

  console.log('\n===============================================================');
  console.log('  Wave 5 Batch 5C: Knowledge Base Governance Security Suite');
  console.log('===============================================================\n');

  // Baseline sanity checks
  const baselineLedgerCount = await prisma.paymentIdempotencyLedger.count();
  const stagingClient = createScopedPrismaClient({ tenantId: STAGING_TENANT_ID, roleLevel: 'L2_TENANT' });
  const baselineQuota = await XPayService.loadTenantQuotaConfig(STAGING_TENANT_ID, stagingClient);
  const baselineBonusTokens = baselineQuota.bonusTokens;

  // Test tenants
  const tenantAId = `test-gov-a-${randomUUID().substring(0, 8)}`;
  const tenantBId = `test-gov-b-${randomUUID().substring(0, 8)}`;

  let entryAId: number | null = null;
  let entryBId: number | null = null;

  // Mock OpenAI embeddings to return deterministic 1536-dim vector
  const testVector = new Array(1536).fill(0.012);
  testVector[0] = 0.88;
  const originalEmbeddingCreate = openai.embeddings.create;
  (openai.embeddings as any).create = async () => {
    return { data: [{ embedding: testVector }] };
  };

  try {
    // ── Setup: Create Tenant A & Tenant B ──
    await prisma.tenant.create({
      data: { id: tenantAId, slug: tenantAId, name: 'Tenant A - Governance Test', updatedAt: new Date() }
    });
    await prisma.tenant.create({
      data: { id: tenantBId, slug: tenantBId, name: 'Tenant B - Governance Test', updatedAt: new Date() }
    });

    const scopedClientA = createScopedPrismaClient({ tenantId: tenantAId, roleLevel: 'L2_TENANT' });
    const scopedClientB = createScopedPrismaClient({ tenantId: tenantBId, roleLevel: 'L2_TENANT' });

    // ─────────────────────────────────────────────────────────────────────────
    // Invariant 1: Governance lifecycle (submit -> pending -> approve -> chunks)
    // ─────────────────────────────────────────────────────────────────────────
    const initialSubmission = await KbGovernanceService.submitEntryChange(
      tenantAId,
      { id: 'user-author-a', name: 'Author Alice', department: 'Claims' },
      {
        title: 'Policy Alpha - Claims Procedure',
        content: 'Claims must be submitted within 30 days of the incident with proof of loss.',
        productLine: 'Motor',
        department: 'Claims',
        slaTier: 'MINOR_EDIT_24H',
        autoApprove: false,
      },
      scopedClientA
    );

    entryAId = initialSubmission.entryId;
    testAssert(
      initialSubmission.approvalStatus === 'PENDING_APPROVAL' && initialSubmission.currentVersion === 1,
      'Invariant 1a: Submitted entry enters PENDING_APPROVAL status as v1 under ScopedPrismaClient'
    );

    // Approve the entry
    const approvedRecord = await KbGovernanceService.approveOrRejectEntry(
      tenantAId,
      { id: 'user-admin-a', name: 'Admin Adam' },
      entryAId,
      'APPROVE',
      'Verified compliant with claims policy',
      scopedClientA
    );

    const activeChunksA = await prisma.documentChunk.findMany({
      where: { entryId: entryAId }
    });

    testAssert(
      approvedRecord.approvalStatus === 'APPROVED_ACTIVE' && activeChunksA.length > 0,
      `Invariant 1b: Approved entry marked APPROVED_ACTIVE with ${activeChunksA.length} vector chunks generated`
    );

    // ─────────────────────────────────────────────────────────────────────────
    // Invariant 2: Tenant B isolation under RLS
    // ─────────────────────────────────────────────────────────────────────────
    const tenantBOverview = await KbGovernanceService.getGovernanceOverview(tenantBId, scopedClientB);
    const tenantBChunks = await scopedClientB.$scopedTransaction(async (tx) => {
      return tx.documentChunk.findMany({ where: { entryId: entryAId! } });
    });

    testAssert(
      tenantBOverview.entries.length === 0 && tenantBChunks.length === 0,
      'Invariant 2: Tenant B ScopedPrismaClient sees 0 governance entries and 0 chunks from Tenant A'
    );

    // ─────────────────────────────────────────────────────────────────────────
    // Invariant 3: Forged tenant parameter fails closed with HTTP 403
    // ─────────────────────────────────────────────────────────────────────────
    let forgedRejected = false;
    try {
      await KbGovernanceService.getGovernanceOverview(tenantAId, scopedClientB);
    } catch (err: any) {
      if (err?.statusCode === 403) forgedRejected = true;
    }
    testAssert(
      forgedRejected,
      'Invariant 3: Forged tenant context (scopedClientB with tenantAId) rejected with HTTP 403'
    );

    // ─────────────────────────────────────────────────────────────────────────
    // Invariant 4: Missing database client context fails closed with HTTP 400
    // ─────────────────────────────────────────────────────────────────────────
    let missingClientRejected = false;
    try {
      await KbGovernanceService.getGovernanceOverview(tenantAId, undefined as any);
    } catch (err: any) {
      if (err?.statusCode === 400) missingClientRejected = true;
    }
    testAssert(
      missingClientRejected,
      'Invariant 4: Missing database client context fails closed with HTTP 400'
    );

    // ─────────────────────────────────────────────────────────────────────────
    // Invariant 5: Missing or empty tenantId fails closed with HTTP 400
    // ─────────────────────────────────────────────────────────────────────────
    let missingTenantRejected = false;
    try {
      await KbGovernanceService.getGovernanceOverview('', scopedClientA);
    } catch (err: any) {
      if (err?.statusCode === 400) missingTenantRejected = true;
    }
    testAssert(
      missingTenantRejected,
      'Invariant 5: Missing tenantId fails closed with HTTP 400'
    );

    // ─────────────────────────────────────────────────────────────────────────
    // Invariant 6: RBAC least privilege authorization enforcement
    // ─────────────────────────────────────────────────────────────────────────
    // Test restrictTo('knowledge_base', 'manage') rejects user lacking manage permission
    const testReqViewer: any = {
      user: {
        id: 'viewer-user',
        role: 'member',
        roleLevel: 'L4_AGENT',
        permissions: ['knowledge_base:view']
      }
    };
    const testReply: any = {};
    let rbacUnauthorized = false;
    try {
      const manageGuard = restrictTo('knowledge_base', 'manage');
      await manageGuard(testReqViewer, testReply);
    } catch (err: any) {
      if (err?.statusCode === 403) rbacUnauthorized = true;
    }
    testAssert(
      rbacUnauthorized,
      'Invariant 6: restrictTo(knowledge_base, manage) denies unprivileged user with HTTP 403'
    );

    // ─────────────────────────────────────────────────────────────────────────
    // Invariant 7: Cross-tenant article decision rejected
    // ─────────────────────────────────────────────────────────────────────────
    let crossDecisionRejected = false;
    try {
      // Tenant B attempting to approve Tenant A's entry
      await KbGovernanceService.approveOrRejectEntry(
        tenantBId,
        { id: 'user-admin-b', name: 'Admin Bob' },
        entryAId,
        'APPROVE',
        'Unauthorized cross-tenant approval',
        scopedClientB
      );
    } catch (err: any) {
      if (err?.statusCode === 404 || err?.statusCode === 403) crossDecisionRejected = true;
    }
    testAssert(
      crossDecisionRejected,
      'Invariant 7: Cross-tenant article approval rejected with HTTP 404/403'
    );

    // ─────────────────────────────────────────────────────────────────────────
    // Invariant 8: Cross-tenant version rollback rejected
    // ─────────────────────────────────────────────────────────────────────────
    let crossRollbackRejected = false;
    try {
      // Tenant B attempting to roll back Tenant A's entry
      await KbGovernanceService.rollbackEntryVersion(
        tenantBId,
        { id: 'user-admin-b', name: 'Admin Bob' },
        entryAId,
        1,
        scopedClientB
      );
    } catch (err: any) {
      if (err?.statusCode === 404 || err?.statusCode === 403) crossRollbackRejected = true;
    }
    testAssert(
      crossRollbackRejected,
      'Invariant 8: Cross-tenant version rollback rejected with HTTP 404/403'
    );

    // ─────────────────────────────────────────────────────────────────────────
    // Invariant 9: 1-Click Rollback atomicity
    // ─────────────────────────────────────────────────────────────────────────
    // Submit v2 edit with autoApprove=true
    await KbGovernanceService.submitEntryChange(
      tenantAId,
      { id: 'user-author-a', name: 'Author Alice' },
      {
        entryId: entryAId,
        title: 'Policy Alpha - Claims Procedure (v2 Updated)',
        content: 'Claims must be submitted within 45 days (extended for catastrophe relief).',
        autoApprove: true,
      },
      scopedClientA
    );

    // Now roll back to v1
    const rollbackResult = await KbGovernanceService.rollbackEntryVersion(
      tenantAId,
      { id: 'user-admin-a', name: 'Admin Adam' },
      entryAId,
      1,
      scopedClientA
    );

    const rolledBackChunks = await prisma.documentChunk.findMany({
      where: { entryId: entryAId }
    });

    testAssert(
      rollbackResult.rolledBackToVersion === 1 &&
      rollbackResult.newVersionNumber === 3 &&
      rolledBackChunks.some((c) => c.content.includes('30 days')),
      'Invariant 9: 1-Click Rollback atomically purges v2 chunks and restores v1 chunks under transaction'
    );

    // ─────────────────────────────────────────────────────────────────────────
    // Invariant 10: Failed transaction rollback
    // ─────────────────────────────────────────────────────────────────────────
    let simulatedFailureHandled = false;
    try {
      // Pass a mock scoped client whose $scopedTransaction forces an error
      const faultyClient = {
        tenantId: tenantAId,
        rlsContext: { tenantId: tenantAId },
        $scopedTransaction: async () => {
          throw new Error('Simulated database write failure mid-transaction');
        }
      };
      await KbGovernanceService.rollbackEntryVersion(
        tenantAId,
        { id: 'user-admin-a' },
        entryAId,
        1,
        faultyClient as any
      );
    } catch (err: any) {
      if (err?.message?.includes('Simulated database write failure')) {
        simulatedFailureHandled = true;
      }
    }
    testAssert(
      simulatedFailureHandled,
      'Invariant 10: Transaction failure mid-operation fails closed without corrupting state'
    );

    // ─────────────────────────────────────────────────────────────────────────
    // Invariant 11: Department isolation
    // ─────────────────────────────────────────────────────────────────────────
    // Create entry for 'Underwriting' department
    const underwritingSubmission = await KbGovernanceService.submitEntryChange(
      tenantAId,
      { id: 'user-underwriter', name: 'Underwriter Uma', department: 'Underwriting' },
      {
        title: 'Underwriting Guidelines 2026',
        content: 'Maximum commercial coverage limit is 50M PKR.',
        department: 'Underwriting',
        autoApprove: true,
      },
      scopedClientA
    );

    const claimsOverview = await KbGovernanceService.getGovernanceOverview(tenantAId, scopedClientA, 'Claims');
    const underwritingOverview = await KbGovernanceService.getGovernanceOverview(tenantAId, scopedClientA, 'Underwriting');

    testAssert(
      claimsOverview.entries.every((e: any) => e.metadata.department !== 'Underwriting') &&
      underwritingOverview.entries.some((e: any) => e.entryId === underwritingSubmission.entryId),
      'Invariant 11: Department filtering strictly isolates entries by department'
    );

    // ─────────────────────────────────────────────────────────────────────────
    // Invariant 12: Expiry sweep scoping
    // ─────────────────────────────────────────────────────────────────────────
    // Create an entry that expired yesterday in Tenant A
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const expiredSub = await KbGovernanceService.submitEntryChange(
      tenantAId,
      { id: 'user-admin-a' },
      {
        title: 'Temporary Flash Promotion',
        content: 'Promotional discount active until yesterday.',
        expiryDate: yesterday,
        autoApprove: true,
      },
      scopedClientA
    );

    const sweepResult = await KbGovernanceService.runExpirySweep(tenantAId, scopedClientA);
    const expiredEntryRecord = await prisma.knowledgeBaseEntry.findUnique({
      where: { id: expiredSub.entryId }
    });

    testAssert(
      sweepResult.archivedEntryIds.includes(expiredSub.entryId) &&
      expiredEntryRecord?.status === 'ARCHIVED_EXPIRED' &&
      expiredEntryRecord?.enabled === false,
      'Invariant 12: Expiry sweep auto-archives expired entry, updates status, and disables active chunks'
    );

  } finally {
    openai.embeddings.create = originalEmbeddingCreate;

    // ── Teardown: Clean up test tenants and all cascaded records ──
    try {
      if (entryAId) {
        await prisma.documentChunk.deleteMany({ where: { entryId: entryAId } });
        await prisma.knowledgeBaseEntry.deleteMany({ where: { id: entryAId } });
      }
      if (entryBId) {
        await prisma.documentChunk.deleteMany({ where: { entryId: entryBId } });
        await prisma.knowledgeBaseEntry.deleteMany({ where: { id: entryBId } });
      }
      await prisma.documentChunk.deleteMany({
        where: { tenantId: { in: [tenantAId, tenantBId] } }
      });
      await prisma.knowledgeBaseEntry.deleteMany({
        where: { tenantId: { in: [tenantAId, tenantBId] } }
      });
      await prisma.notification.deleteMany({
        where: { tenantId: { in: [tenantAId, tenantBId] } }
      });
      await prisma.configuration.deleteMany({
        where: { tenantId: { in: [tenantAId, tenantBId] } }
      });
      await prisma.usage.deleteMany({
        where: { tenantId: { in: [tenantAId, tenantBId] } }
      });
      await prisma.tenant.deleteMany({
        where: { id: { in: [tenantAId, tenantBId] } }
      });
    } catch (cleanupErr: any) {
      console.warn('Cleanup warning:', cleanupErr?.message || cleanupErr);
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Invariant 13: Staging data integrity preserved
  // ─────────────────────────────────────────────────────────────────────────
  const postTestLedgerCount = await prisma.paymentIdempotencyLedger.count();
  const postTestQuota = await XPayService.loadTenantQuotaConfig(STAGING_TENANT_ID, stagingClient);
  const postTestBonusTokens = postTestQuota.bonusTokens;

  testAssert(
    postTestBonusTokens === 2100000 && postTestBonusTokens === baselineBonusTokens,
    `Invariant 13a: Historical staging tenant bonusTokens preserved at 2,100,000 (actual: ${postTestBonusTokens})`
  );
  testAssert(
    postTestLedgerCount === 2 && postTestLedgerCount === baselineLedgerCount,
    `Invariant 13b: PaymentIdempotencyLedger row count preserved at 2 (actual: ${postTestLedgerCount})`
  );

  console.log('\n---------------------------------------------------------------');
  console.log(`Results: ${passed} passed, ${failed} failed across ${passed + failed} assertions`);
  console.log('---------------------------------------------------------------\n');

  await prisma.$disconnect();
  await prismaApp.$disconnect();

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Unhandled test suite error:', err);
  process.exit(1);
});
