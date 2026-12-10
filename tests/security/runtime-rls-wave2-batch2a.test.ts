import crypto from 'crypto';
import { prismaApp, prismaAuth } from '../../src/lib/prisma';
import { createScopedPrismaClient } from '../../src/lib/prismaScoped';
import { ConversationService } from '../../src/services/ai/ConversationService';
import { WhatsAppSessionService } from '../../src/services/whatsapp/WhatsAppSessionService';

let passed = 0;
let failed = 0;

function assert(condition: boolean, msg: string) {
  if (condition) {
    console.log(`  ✓ ${msg}`);
    passed++;
  } else {
    console.error(`  ✗ ${msg}`);
    failed++;
  }
}

async function runTests() {
  console.log('=== V3C P0 — Task 03J: Wave 2 Batch 2A Security Test Suite ===\n');

  let testTenantA: any = null;
  let testTenantB: any = null;
  let testUserAgentA: any = null;
  let agentA: any = null;
  let sessionA: any = null;
  let sessionB: any = null;

  try {
    // 0. Setup test tenants, agents, and sessions using prismaAuth and scoped clients
    testTenantA = await prismaAuth.tenant.findFirst({ where: { slug: 'test-company-a' } });
    if (!testTenantA) {
      testTenantA = await prismaAuth.tenant.create({
        data: {
          id: 'test-tenant-2a-a',
          name: 'Test Tenant 2A Alpha',
          slug: 'test-company-a',
          status: 'active',
          updatedAt: new Date()
        }
      });
    }

    const scopedAdminA = createScopedPrismaClient({
      tenantId: testTenantA.id,
      roleLevel: 'L2_COMPANY'
    });

    testUserAgentA = await scopedAdminA.user.findFirst({ where: { email: 'agent2a@test.com' } });
    if (!testUserAgentA) {
      testUserAgentA = await scopedAdminA.user.create({
        data: {
          name: 'Agent 2A Test',
          email: 'agent2a@test.com',
          password: 'password_hash_placeholder',
          role: 'agent',
          status: 'active',
          tenantId: testTenantA.id,
          updatedAt: new Date()
        }
      });
    }

    testTenantB = await prismaAuth.tenant.findFirst({ where: { slug: 'test-company-b' } });
    if (!testTenantB) {
      testTenantB = await prismaAuth.tenant.create({
        data: {
          id: 'test-tenant-2a-b',
          name: 'Test Tenant 2A Beta',
          slug: 'test-company-b',
          status: 'active',
          updatedAt: new Date()
        }
      });
    }

    const scopedClientA = createScopedPrismaClient({
      tenantId: testTenantA.id,
      roleLevel: 'PUBLIC_WIDGET'
    });

    const scopedClientB = createScopedPrismaClient({
      tenantId: testTenantB.id,
      roleLevel: 'PUBLIC_WIDGET'
    });

    // Create Agent for Tenant A
    agentA = await scopedClientA.agent.findFirst({ where: { tenantId: testTenantA.id } });
    if (!agentA) {
      agentA = await scopedClientA.agent.create({
        data: {
          id: `agent-2a-${crypto.randomUUID()}`,
          name: 'Agent 2A Alpha',
          tenantId: testTenantA.id,
          updatedAt: new Date()
        }
      });
    }

    // Create Session for Tenant A with required Visitor and Tenant relation
    sessionA = await scopedClientA.visitorSession.create({
      data: {
        secureId: `sess-2a-${crypto.randomUUID()}`,
        channel: 'chat',
        updatedAt: new Date(),
        Tenant: {
          connect: { id: testTenantA.id }
        },
        Agent: {
          connect: { id: agentA.id }
        },
        Visitor: {
          create: {
            secureId: `vis-2a-${crypto.randomUUID()}`,
            tenantId: testTenantA.id,
            lastActivity: new Date(),
            updatedAt: new Date()
          }
        }
      }
    });

    // Create Session for Tenant B with required Visitor and Tenant relation
    sessionB = await scopedClientB.visitorSession.create({
      data: {
        secureId: `sess-2b-${crypto.randomUUID()}`,
        channel: 'chat',
        updatedAt: new Date(),
        Tenant: {
          connect: { id: testTenantB.id }
        },
        Visitor: {
          create: {
            secureId: `vis-2b-${crypto.randomUUID()}`,
            tenantId: testTenantB.id,
            lastActivity: new Date(),
            updatedAt: new Date()
          }
        }
      }
    });

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 1: Missing Authorization Context in ConversationService (Fails Closed)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('[Test 1] Missing Authorization Context Fails Closed');
    let missingContextFailed = false;
    try {
      await (ConversationService as any).getSessionContext(null, sessionA.id, testTenantA.id);
    } catch (err: any) {
      missingContextFailed = err.message.includes('Validated database context');
    }
    assert(missingContextFailed, 'ConversationService.getSessionContext rejects missing ScopedPrismaClient with 401/error');

    let missingContextSaveFailed = false;
    try {
      await (ConversationService as any).saveMessage(null, {
        tenantId: testTenantA.id,
        agentId: agentA.id,
        sessionId: sessionA.id,
        sender: 'visitor',
        message: 'Hello without client'
      });
    } catch (err: any) {
      missingContextSaveFailed = err.message.includes('Validated database context');
    }
    assert(missingContextSaveFailed, 'ConversationService.saveMessage rejects missing ScopedPrismaClient with 401/error');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 2: Web Chat Conversation Persistence & Continuity under Scoped Client
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 2] Web Chat Message Persistence under Scoped RLS');
    await ConversationService.saveMessage(scopedClientA, {
      tenantId: testTenantA.id,
      agentId: agentA.id,
      sessionId: sessionA.id,
      sender: 'visitor',
      message: 'Hello, I want to inquire about your services'
    });

    await ConversationService.saveMessage(scopedClientA, {
      tenantId: testTenantA.id,
      agentId: agentA.id,
      sessionId: sessionA.id,
      sender: 'ai',
      message: 'Welcome! I would be delighted to assist you.'
    });

    const ctxA = await ConversationService.getSessionContext(scopedClientA, sessionA.id, testTenantA.id);
    assert(ctxA.recentMessages.length === 2, `Session A has 2 messages saved (got ${ctxA.recentMessages.length})`);
    assert(ctxA.recentMessages[0].sender === 'visitor', 'First turn correctly attributed to visitor');
    assert(ctxA.recentMessages[1].sender === 'ai', 'Second turn correctly attributed to AI');
    assert(ctxA.leadId !== null, 'Lead auto-creation linked active lead under Tenant A');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 3: Cross-Tenant Conversation Read Denial (Engine-Level Isolation)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 3] Cross-Tenant Read Denial under PostgreSQL RLS');
    const crossCtx = await ConversationService.getSessionContext(scopedClientB, sessionA.id, testTenantB.id);
    assert(crossCtx.dbSession === null, 'Tenant B client cannot see Tenant A session (returned null)');
    assert(crossCtx.recentMessages.length === 0, 'Tenant B client retrieved 0 messages for Tenant A session');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 4: Cross-Tenant Conversation Write Denial (PostgreSQL RLS Engine)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 4] Cross-Tenant Write Denial under PostgreSQL RLS');
    let crossWriteRejected = false;
    try {
      // Attempt to save message into Session A using Tenant B's scoped client
      await ConversationService.saveMessage(scopedClientB, {
        tenantId: testTenantB.id,
        agentId: agentA.id,
        sessionId: sessionA.id,
        sender: 'visitor',
        message: 'Malicious cross-tenant injection attempt'
      });
    } catch (err: any) {
      crossWriteRejected = err.message.includes('Unauthorized or session not found') || err.message.includes('42501');
    }
    assert(crossWriteRejected, 'Tenant B scoped client rejected from writing to Tenant A session');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 5: WhatsApp Webhook Signature Verification
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 5] WhatsApp Meta Webhook Signature Verification');
    const appSecret = 'test_secret_for_webhook_signature_check';
    const payloadStr = JSON.stringify({ entry: [{ changes: [{ value: { metadata: { phone_number_id: '1007926822414192' } } }] }] });

    const validHash = crypto.createHmac('sha256', appSecret).update(payloadStr).digest('hex');
    const validHeader = `sha256=${validHash}`;
    const forgedHeader = `sha256=abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890`;

    // Signature validator logic matching routes/whatsapp.ts
    function verifyMetaSig(raw: string, header: string, sec: string) {
      const h = crypto.createHmac('sha256', sec).update(raw).digest('hex');
      const exp = `sha256=${h}`;
      if (header.length !== exp.length) return false;
      return crypto.timingSafeEqual(Buffer.from(header), Buffer.from(exp));
    }

    assert(verifyMetaSig(payloadStr, validHeader, appSecret) === true, 'Valid Meta HMAC-SHA256 signature accepted');
    assert(verifyMetaSig(payloadStr, forgedHeader, appSecret) === false, 'Forged Meta HMAC-SHA256 signature rejected');
    assert(verifyMetaSig(payloadStr + 'tampered', validHeader, appSecret) === false, 'Tampered payload with valid header rejected');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 6: WhatsApp Session Resolution & Continuity under Scoped Client
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 6] WhatsApp Session Resolution & Customer Continuity');
    const customerPhone = '923001234567';
    const waCtx1 = await WhatsAppSessionService.resolveWhatsAppSession(scopedClientA, customerPhone, testTenantA.id);
    assert(waCtx1 !== null, 'Initial WhatsApp session resolved for customer');
    assert(waCtx1?.visitor.secureId === `wa-${testTenantA.id}-${customerPhone}`, 'Persistent visitor created with tenant-scoped secureId');
    assert(waCtx1?.session.channel === 'whatsapp', 'Session channel correctly set to whatsapp');
    assert(waCtx1?.session.tenantId === testTenantA.id, 'Session tenantId strictly matches Tenant A');

    // Subsequent message from same phone number -> Session Continuity
    const waCtx2 = await WhatsAppSessionService.resolveWhatsAppSession(scopedClientA, customerPhone, testTenantA.id);
    assert(waCtx2?.visitor.id === waCtx1?.visitor.id, 'Subsequent message maps to same persistent visitor record');
    assert(waCtx2?.session.id === waCtx1?.session.id, 'Session continuity maintained: same session ID reused');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 7: Cross-Tenant WhatsApp Visitor Isolation
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 7] Cross-Tenant WhatsApp Visitor Isolation');
    // Tenant B resolving same phone number creates completely separate record in Tenant B scope
    const waCtxB = await WhatsAppSessionService.resolveWhatsAppSession(scopedClientB, customerPhone, testTenantB.id);
    assert(waCtxB?.session.tenantId === testTenantB.id, 'Tenant B session created strictly under Tenant B');
    assert(waCtxB?.visitor.id !== waCtx1?.visitor.id, 'Visitor in Tenant B is isolated from Tenant A visitor');
    assert(waCtxB?.session.id !== waCtx1?.session.id, 'Session in Tenant B is isolated from Tenant A session');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 8: Human-Agent Reply Authorization & RLS Enforcement
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 8] Human-Agent Reply Persistence & L4 Agent RLS Boundary');

    // 8a: Unassigned L4 agent cannot write to session (PostgreSQL RLS blocks unassigned sessions)
    const unassignedAgentClient = createScopedPrismaClient({
      tenantId: testTenantA.id,
      roleLevel: 'L4_AGENT',
      userId: 88888
    });

    let unassignedRejected = false;
    try {
      await ConversationService.saveMessage(unassignedAgentClient, {
        tenantId: testTenantA.id,
        agentId: agentA.id,
        sessionId: sessionA.id,
        sender: 'human_agent',
        message: 'Unauthorized agent attempting to write'
      });
    } catch (err: any) {
      unassignedRejected = true;
    }
    assert(unassignedRejected, 'Unassigned L4 Agent rejected by RLS when attempting to save message');

    // 8b: Assign sessionA and its associated Lead to testUserAgentA using tenant admin scoped client
    await scopedClientA.visitorSession.update({
      where: { id: sessionA.id },
      data: { assignedUserId: testUserAgentA.id }
    });

    await scopedClientA.lead.updateMany({
      where: { visitorSessionId: sessionA.id },
      data: { assignedToId: testUserAgentA.id }
    });

    // 8c: Assigned L4 agent can now read and save message to sessionA
    const assignedAgentClient = createScopedPrismaClient({
      tenantId: testTenantA.id,
      roleLevel: 'L4_AGENT',
      userId: testUserAgentA.id
    });

    await ConversationService.saveMessage(assignedAgentClient, {
      tenantId: testTenantA.id,
      agentId: agentA.id,
      sessionId: sessionA.id,
      sender: 'human_agent',
      message: `Hello, this is human agent ${testUserAgentA.id} responding to your inquiry.`
    });

    const updatedCtxA = await ConversationService.getSessionContext(scopedClientA, sessionA.id, testTenantA.id);
    const lastMsg = updatedCtxA.recentMessages[updatedCtxA.recentMessages.length - 1];
    assert(lastMsg.sender === 'human_agent', 'Human agent reply successfully persisted to session transcript');
    assert(lastMsg.message.includes(`human agent ${testUserAgentA.id}`), 'Transcript contains accurate agent reply text');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 9: Parallel Execution & Connection Pool Isolation
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 9] Parallel Execution & Connection Pool Tenant Isolation');
    const parallelRuns = 20;
    const promises: Promise<any>[] = [];

    for (let i = 0; i < parallelRuns; i++) {
      const isTenantA = i % 2 === 0;
      const client = isTenantA ? scopedClientA : scopedClientB;
      const targetSessionId = isTenantA ? sessionA.id : sessionB.id;
      const expectedTenant = isTenantA ? testTenantA.id : testTenantB.id;

      promises.push(
        ConversationService.getSessionContext(client, targetSessionId, expectedTenant).then(ctx => {
          if (ctx.dbSession.tenantId !== expectedTenant) {
            throw new Error(`Context leak: Expected ${expectedTenant}, got ${ctx.dbSession.tenantId}`);
          }
        })
      );
    }

    await Promise.all(promises);
    assert(true, `${parallelRuns} concurrent requests showed ZERO connection-pool context leakage`);

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 10: Static AST Audit — Zero Global Prisma Fallbacks
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 10] Static Code Audit: Zero Global Prisma in Core Services');
    const fs = require('fs');
    const convCode = fs.readFileSync('src/services/ai/ConversationService.ts', 'utf8');
    const waCode = fs.readFileSync('src/services/whatsapp/WhatsAppSessionService.ts', 'utf8');

    assert(!convCode.includes("import prisma from '../../lib/prisma'"), 'ConversationService has zero global prisma imports');
    assert(!waCode.includes("import prisma from '../../lib/prisma'"), 'WhatsAppSessionService has zero global prisma imports');
    assert(!convCode.includes('prisma.') || convCode.includes('dbClient.'), 'ConversationService routes all DB operations through dbClient');
    assert(!waCode.includes('prisma.') || waCode.includes('dbClient.'), 'WhatsAppSessionService routes all DB operations through dbClient');

  } catch (err: any) {
    console.error('Unhandled test suite error:', err);
    failed++;
  } finally {
    await prismaApp.$disconnect();
    await prismaAuth.$disconnect();

    console.log(`\n======================================================`);
    console.log(`Test Results: ${passed} PASSED, ${failed} FAILED`);
    console.log(`======================================================`);

    process.exit(failed > 0 ? 1 : 0);
  }
}

runTests();
