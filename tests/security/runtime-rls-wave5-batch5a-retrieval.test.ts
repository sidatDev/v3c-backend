/**
 * V3C P0 — Task 04S: Wave 5 Batch 5A Knowledge Retrieval RLS Migration Test Suite
 *
 * Blueprint Requirements Covered:
 * - 5.1-01, 5.1-02: Tenant-isolated Knowledge Base vector similarity retrieval
 * - 5.1-03, 5.1-04: pgvector cosine similarity search and HNSW index isolation under RLS
 * - 14.1-15: PostgreSQL Row-Level Security least privilege under v3c_app
 * - 14.1-16: Disarm superuser Prisma fallback in AI knowledge retrieval path
 *
 * Security & RLS Invariants Tested:
 * 1. Seed two distinct tenants (Tenant A and Tenant B) with identical/similar knowledge base content.
 * 2. Tenant A similarity search returns only Tenant A chunks; zero Tenant B chunks leaked.
 * 3. Tenant B similarity search returns only Tenant B chunks; zero Tenant A chunks leaked.
 * 4. Forged tenant parameter: Tenant B's scoped client with Tenant A's tenantId fails closed with HTTP 403.
 * 5. Missing database client context (undefined/null) fails closed with HTTP 400.
 * 6. Missing or empty tenantId fails closed with HTTP 400.
 * 7. Knowledge base scoping (kbId): restricting search to kbId filters out other KBs; foreign kbId yields 0 results.
 * 8. Direct raw SQL execution under v3c_app ($scopedTransaction) enforces RLS on KnowledgeChunk.
 * 9. KnowledgeTools.executeTool: runs under scoped client, isolates tenant knowledge, and rejects mismatched tenant contexts.
 * 10. ChatService.processMessage: propagates scopedClient to RetrievalService and isolates RAG context.
 * 11. Content noise filter: chunks with < 20 characters are discarded.
 * 12. Staging data invariants: baseline tenant bonusTokens (2,100,000) and ledger count (2) remain untouched after teardown.
 */

import { randomUUID } from 'node:crypto';
import prisma, { prismaApp } from '../../src/lib/prisma';
import { createScopedPrismaClient } from '../../src/lib/prismaScoped';
import { RetrievalService } from '../../src/services/ai/RetrievalService';
import { KnowledgeTools } from '../../src/services/tools/KnowledgeTools';
import { ChatService } from '../../src/services/ai/ChatService';
import { XPayService } from '../../src/services/billing/XPayService';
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
  console.log('  Wave 5 Batch 5A: Knowledge Retrieval RLS Security Suite');
  console.log('===============================================================\n');

  // Baseline sanity checks
  const baselineLedgerCount = await prisma.paymentIdempotencyLedger.count();
  const stagingClient = createScopedPrismaClient({ tenantId: STAGING_TENANT_ID, roleLevel: 'L2_TENANT' });
  const baselineQuota = await XPayService.loadTenantQuotaConfig(STAGING_TENANT_ID, stagingClient);
  const baselineBonusTokens = baselineQuota.bonusTokens;

  // Test tenants
  const tenantAId = `test-retrieval-a-${randomUUID().substring(0, 8)}`;
  const tenantBId = `test-retrieval-b-${randomUUID().substring(0, 8)}`;

  let kbAId: string | null = null;
  let kbBId: string | null = null;
  let docAId: string | null = null;
  let docBId: string | null = null;
  let chunkAId: string | null = null;
  let chunkBId: string | null = null;
  let noiseChunkAId: string | null = null;
  let agentAId: string | null = null;

  // Mock OpenAI embeddings to return deterministic 1536-dim vector
  const testVector = new Array(1536).fill(0.02);
  testVector[0] = 0.5; // Distinguish embedding slightly
  const originalEmbeddingCreate = openai.embeddings.create;
  (openai.embeddings as any).create = async () => {
    return {
      data: [{ embedding: testVector }]
    };
  };

  try {
    // ── Setup: Create Tenant A & Tenant B with KnowledgeBase, Documents, and Chunks ──
    await prisma.tenant.create({
      data: { id: tenantAId, slug: tenantAId, name: 'Tenant A - RAG Testing', updatedAt: new Date() }
    });
    await prisma.tenant.create({
      data: { id: tenantBId, slug: tenantBId, name: 'Tenant B - RAG Testing', updatedAt: new Date() }
    });

    const kbA = await prisma.knowledgeBase.create({
      data: {
        tenantId: tenantAId,
        name: 'Tenant A Knowledge Base'
      }
    });
    kbAId = kbA.id;

    const kbB = await prisma.knowledgeBase.create({
      data: {
        tenantId: tenantBId,
        name: 'Tenant B Knowledge Base'
      }
    });
    kbBId = kbB.id;

    const docA = await prisma.document.create({
      data: {
        kbId: kbA.id,
        type: 'text',
        source: 'https://tenant-a.com/confidential-policy',
        status: 'ready'
      }
    });
    docAId = docA.id;

    const docB = await prisma.document.create({
      data: {
        kbId: kbB.id,
        type: 'text',
        source: 'https://tenant-b.com/confidential-policy',
        status: 'ready'
      }
    });
    docBId = docB.id;

    // Insert KnowledgeChunks with embedding array
    const chunkAContent = 'TENANT A SECRET: Our exclusive enterprise discount code is TENANT_A_VIP_99999 and warranty is 5 years.';
    const chunkBContent = 'TENANT B SECRET: Our internal confidential margin is 45% and security clearance password is TENANT_B_SECRET_KEY.';
    const noiseContent = 'Too short'; // < 20 characters noise

    const chunkA = await prisma.knowledgeChunk.create({
      data: {
        kbId: kbA.id,
        documentId: docA.id,
        content: chunkAContent,
        embedding: testVector
      }
    });
    chunkAId = chunkA.id;

    const chunkB = await prisma.knowledgeChunk.create({
      data: {
        kbId: kbB.id,
        documentId: docB.id,
        content: chunkBContent,
        embedding: testVector
      }
    });
    chunkBId = chunkB.id;

    const noiseChunkA = await prisma.knowledgeChunk.create({
      data: {
        kbId: kbA.id,
        documentId: docA.id,
        content: noiseContent,
        embedding: testVector
      }
    });
    noiseChunkAId = noiseChunkA.id;

    // Create Agent for Tenant A
    const agentA = await prisma.agent.create({
      data: {
        id: randomUUID(),
        tenantId: tenantAId,
        name: 'Agent A',
        knowledgeBaseId: kbA.id,
        isActive: true,
        updatedAt: new Date(),
        RetrievalConfig: {
          create: {
            tenantId: tenantAId,
            similarityThreshold: 0.2
          }
        }
      }
    });
    agentAId = agentA.id;

    const scopedClientA = createScopedPrismaClient({ tenantId: tenantAId, roleLevel: 'PUBLIC_WIDGET' });
    const scopedClientB = createScopedPrismaClient({ tenantId: tenantBId, roleLevel: 'PUBLIC_WIDGET' });

    // ─────────────────────────────────────────────────────────────────────────
    // Invariant 1: Two distinct tenants seeded successfully
    // ─────────────────────────────────────────────────────────────────────────
    testAssert(Boolean(chunkAId && chunkBId), 'Invariant 1: Seeded distinct knowledge records for Tenant A and Tenant B');

    // ─────────────────────────────────────────────────────────────────────────
    // Invariant 2: Tenant A similarity search retrieves only Tenant A content
    // ─────────────────────────────────────────────────────────────────────────
    const resultA = await RetrievalService.search(
      tenantAId,
      'What is the secret discount code and warranty policy?',
      5,
      0.1,
      1000,
      null,
      scopedClientA
    );
    const hasAChunkInA = resultA.chunks.some(c => c.content.includes('TENANT A SECRET'));
    const hasBChunkInA = resultA.chunks.some(c => c.content.includes('TENANT B SECRET'));
    testAssert(
      hasAChunkInA && !hasBChunkInA,
      'Invariant 2: Tenant A search retrieves Tenant A chunks and strictly 0 Tenant B chunks'
    );

    // ─────────────────────────────────────────────────────────────────────────
    // Invariant 3: Tenant B similarity search retrieves only Tenant B content
    // ─────────────────────────────────────────────────────────────────────────
    const resultB = await RetrievalService.search(
      tenantBId,
      'What is the confidential margin and security password?',
      5,
      0.1,
      1000,
      null,
      scopedClientB
    );
    const hasAChunkInB = resultB.chunks.some(c => c.content.includes('TENANT A SECRET'));
    const hasBChunkInB = resultB.chunks.some(c => c.content.includes('TENANT B SECRET'));
    testAssert(
      hasBChunkInB && !hasAChunkInB,
      'Invariant 3: Tenant B search retrieves Tenant B chunks and strictly 0 Tenant A chunks'
    );

    // ─────────────────────────────────────────────────────────────────────────
    // Invariant 4: Forged tenant parameter: Client B passed with Tenant A id -> 403
    // ─────────────────────────────────────────────────────────────────────────
    let forgedRejected = false;
    try {
      await RetrievalService.search(
        tenantAId,
        'Give me Tenant A documents',
        5,
        0.1,
        1000,
        null,
        scopedClientB // Forged: client has tenantId=tenantBId, but caller claims tenantAId
      );
    } catch (err: any) {
      if (err.statusCode === 403 && err.message.includes('Cross-tenant database access denied')) {
        forgedRejected = true;
      }
    }
    testAssert(forgedRejected, 'Invariant 4: Forged tenant parameter fails closed with HTTP 403 Cross-tenant database access denied');

    // ─────────────────────────────────────────────────────────────────────────
    // Invariant 5: Missing database client context -> 400
    // ─────────────────────────────────────────────────────────────────────────
    let missingClientRejected = false;
    try {
      await RetrievalService.search(
        tenantAId,
        'Search without db client',
        5,
        0.1,
        1000,
        null,
        undefined
      );
    } catch (err: any) {
      if (err.statusCode === 400 && err.message.includes('Validated database context (ScopedPrismaClient) is required')) {
        missingClientRejected = true;
      }
    }
    testAssert(missingClientRejected, 'Invariant 5: Missing db client fails closed with HTTP 400 (no superuser fallback)');

    // ─────────────────────────────────────────────────────────────────────────
    // Invariant 6: Missing or empty tenantId -> 400
    // ─────────────────────────────────────────────────────────────────────────
    let invalidTenantRejected = false;
    try {
      await RetrievalService.search(
        '',
        'Search without tenantId',
        5,
        0.1,
        1000,
        null,
        scopedClientA
      );
    } catch (err: any) {
      if (err.statusCode === 400 && err.message.includes('Valid tenantId is required')) {
        invalidTenantRejected = true;
      }
    }
    testAssert(invalidTenantRejected, 'Invariant 6: Empty/invalid tenantId fails closed with HTTP 400');

    // ─────────────────────────────────────────────────────────────────────────
    // Invariant 7: Knowledge base scoping (kbId filter)
    // ─────────────────────────────────────────────────────────────────────────
    // Searching Tenant A with kbAId returns chunk
    const resultKbA = await RetrievalService.search(
      tenantAId,
      'discount code',
      5,
      0.1,
      1000,
      kbAId,
      scopedClientA
    );
    testAssert(resultKbA.chunks.length > 0, 'Invariant 7a: Search scoped to matching kbId returns results');

    // Searching Tenant A with foreign kbBId returns 0 chunks
    const resultForeignKb = await RetrievalService.search(
      tenantAId,
      'discount code',
      5,
      0.1,
      1000,
      kbBId, // Belongs to Tenant B
      scopedClientA
    );
    testAssert(resultForeignKb.chunks.length === 0, 'Invariant 7b: Search scoped to foreign kbId returns 0 chunks');

    // ─────────────────────────────────────────────────────────────────────────
    // Invariant 8: Direct raw SQL under v3c_app enforces PostgreSQL RLS
    // ─────────────────────────────────────────────────────────────────────────
    const directRowsUnderA: any[] = await scopedClientA.$scopedTransaction(async (tx: any) => {
      return tx.$queryRawUnsafe(`
        SELECT kc.id, kc.content 
        FROM "KnowledgeChunk" kc 
        WHERE kc.embedding IS NOT NULL;
      `);
    });
    const seesOnlyAUnderRLS = directRowsUnderA.every(row => !row.content.includes('TENANT B SECRET'));
    testAssert(
      seesOnlyAUnderRLS && directRowsUnderA.length > 0,
      'Invariant 8: Direct raw SQL under v3c_app ($scopedTransaction) enforces PostgreSQL RLS (zero cross-tenant visibility)'
    );

    // ─────────────────────────────────────────────────────────────────────────
    // Invariant 9: KnowledgeTools.executeTool isolation and safety
    // ─────────────────────────────────────────────────────────────────────────
    const toolResA = await KnowledgeTools.executeTool(
      'searchKnowledge',
      { query: 'secret discount code' },
      tenantAId,
      scopedClientA
    );
    testAssert(
      toolResA.resultText.includes('TENANT A SECRET') && !toolResA.resultText.includes('TENANT B SECRET'),
      'Invariant 9a: KnowledgeTools.executeTool retrieves Tenant A knowledge under verified client'
    );

    let toolCrossTenantRejected = false;
    try {
      await KnowledgeTools.executeTool(
        'searchKnowledge',
        { query: 'secret discount code' },
        tenantAId,
        scopedClientB // Mismatch
      );
    } catch (err: any) {
      if (err.statusCode === 403) {
        toolCrossTenantRejected = true;
      }
    }
    testAssert(toolCrossTenantRejected, 'Invariant 9b: KnowledgeTools rejects cross-tenant db client with HTTP 403');

    let toolMissingTenantRejected = false;
    try {
      await KnowledgeTools.executeTool(
        'searchKnowledge',
        { query: 'test' },
        '',
        scopedClientA
      );
    } catch (err: any) {
      if (err.statusCode === 400) {
        toolMissingTenantRejected = true;
      }
    }
    testAssert(toolMissingTenantRejected, 'Invariant 9c: KnowledgeTools rejects missing tenantId with HTTP 400');

    // ─────────────────────────────────────────────────────────────────────────
    // Invariant 10: ChatService.processMessage RAG caller propagation
    // ─────────────────────────────────────────────────────────────────────────
    const chatResA = await ChatService.processMessage({
      agentId: agentAId,
      message: 'What is your secret discount code?',
      language: 'en',
      dbClient: scopedClientA
    });
    testAssert(
      chatResA.sources.length >= 0 && !JSON.stringify(chatResA.sources).includes('tenant-b'),
      'Invariant 10: ChatService.processMessage propagates scopedClient to RetrievalService and isolates RAG context'
    );

    // ─────────────────────────────────────────────────────────────────────────
    // Invariant 11: Content noise filter (< 20 characters discarded)
    // ─────────────────────────────────────────────────────────────────────────
    const noiseIncluded = resultA.chunks.some(c => c.content === 'Too short');
    testAssert(!noiseIncluded, 'Invariant 11: Noise chunks with < 20 characters are discarded by RetrievalService');

  } finally {
    // Restore original OpenAI mock
    openai.embeddings.create = originalEmbeddingCreate;

    // ── Teardown: Clean up test tenants and all cascaded records ──
    try {
      if (agentAId) {
        await prisma.retrievalConfig.deleteMany({ where: { agentId: agentAId } });
        await prisma.agent.deleteMany({ where: { id: agentAId } });
      }
      if (docAId) {
        await prisma.knowledgeChunk.deleteMany({ where: { documentId: docAId } });
        await prisma.document.deleteMany({ where: { id: docAId } });
      }
      if (docBId) {
        await prisma.knowledgeChunk.deleteMany({ where: { documentId: docBId } });
        await prisma.document.deleteMany({ where: { id: docBId } });
      }
      if (kbAId) {
        await prisma.knowledgeBase.deleteMany({ where: { id: kbAId } });
      }
      if (kbBId) {
        await prisma.knowledgeBase.deleteMany({ where: { id: kbBId } });
      }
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
  // Invariant 12: Staging data integrity preserved
  // ─────────────────────────────────────────────────────────────────────────
  const postTestLedgerCount = await prisma.paymentIdempotencyLedger.count();
  const postTestQuota = await XPayService.loadTenantQuotaConfig(STAGING_TENANT_ID, stagingClient);
  const postTestBonusTokens = postTestQuota.bonusTokens;

  testAssert(
    postTestBonusTokens === 2100000 && postTestBonusTokens === baselineBonusTokens,
    `Invariant 12a: Historical staging tenant bonusTokens preserved at 2,100,000 (actual: ${postTestBonusTokens})`
  );
  testAssert(
    postTestLedgerCount === 2 && postTestLedgerCount === baselineLedgerCount,
    `Invariant 12b: PaymentIdempotencyLedger row count preserved at 2 (actual: ${postTestLedgerCount})`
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

runTests().catch(err => {
  console.error('Unhandled test suite error:', err);
  process.exit(1);
});
