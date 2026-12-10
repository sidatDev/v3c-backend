/**
 * V3C P0 — Task 03S: Wave 3 Batch 3A Leads & AI Qualification RLS Acceptance Test Suite
 *
 * Verifies that:
 * 1. src/routes/leads.ts strictly enforces least-privileged database access via request.prisma
 *    (v3c_app role under PostgreSQL FORCE ROW LEVEL SECURITY) with zero global prisma imports.
 * 2. src/services/ai/LeadQualificationService.ts requires a validated ScopedPrismaClient and fails closed.
 * 3. Cross-tenant lead queries, searches, and transcripts strictly isolated (IDOR returns 404).
 * 4. Soft-delete executes atomically under db.$scopedTransaction and L4 Agents are blocked with 403.
 * 5. Public widget callers cannot forge tenant identities or obtain unprivileged database access.
 * 6. AI lead qualification cannot read or update another tenant's records.
 */

import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import fs from 'fs';
import path from 'path';
import app from '../../src/app';
import prisma, { prismaApp, prismaAuth } from '../../src/lib/prisma';
import { createScopedPrismaClient } from '../../src/lib/prismaScoped';
import { LeadQualificationService } from '../../src/services/ai/LeadQualificationService';

const JWT_SECRET = process.env.JWT_SECRET || 'test_jwt_secret_for_auth_testing_only';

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
  console.log('=== V3C P0 — Task 03S: Wave 3 Batch 3A Security Test Suite ===\n');

  const TENANT_A_ID = `t-3a-a-${randomUUID()}`;
  const SLUG_A = `b3a-alpha-${randomUUID().slice(0, 8)}`;
  const TENANT_B_ID = `t-3a-b-${randomUUID()}`;
  const DEPT_A_ID = `dept-3a-a-${randomUUID()}`;
  const DEPT_B_ID = `dept-3a-b-${randomUUID()}`;

  let userAdminA: any;
  let userAdminB: any;
  let userManagerDeptA: any;
  let userAgentA: any;

  let tokenAdminA: string;
  let tokenAdminB: string;
  let tokenManagerDeptA: string;
  let tokenAgentA: string;

  let sessionA1: any;
  let sessionA2: any;
  let sessionB1: any;

  let interestedA1: any;
  let interestedA2: any;
  let interestedB1: any;

  let potentialA1: any;
  let potentialB1: any;

  try {
    await app.ready();

    // ======================================================
    // 0. Static Code & Architecture Audits
    // ======================================================
    console.log('--- 0. Static Code & Architecture Audits ---');

    const leadsSource = fs.readFileSync(path.join(__dirname, '../../src/routes/leads.ts'), 'utf8');
    const leadQualSource = fs.readFileSync(path.join(__dirname, '../../src/services/ai/LeadQualificationService.ts'), 'utf8');
    const publicSource = fs.readFileSync(path.join(__dirname, '../../src/routes/public.ts'), 'utf8');
    const realtimeSource = fs.readFileSync(path.join(__dirname, '../../src/services/ai/RealtimeSessionManager.ts'), 'utf8');

    assert(
      !leadsSource.includes("import prisma from '../lib/prisma'") &&
      !leadsSource.includes('import prisma from "@/lib/prisma"') &&
      !leadsSource.includes("import prisma from '../../lib/prisma'"),
      'Zero global superuser prisma imports in src/routes/leads.ts'
    );

    assert(
      !leadsSource.includes('prisma.interestedClient') &&
      !leadsSource.includes('prisma.potentialClient') &&
      !leadsSource.includes('prisma.tenant') &&
      !leadsSource.includes('prisma.$transaction'),
      'Zero direct prisma calls in src/routes/leads.ts (all routed via request.prisma / db.$scopedTransaction)'
    );

    assert(
      !leadQualSource.includes("import prisma from '../../lib/prisma'") &&
      !leadQualSource.includes('import prisma from "@/lib/prisma"'),
      'Zero global superuser prisma imports in LeadQualificationService.ts'
    );

    assert(
      leadQualSource.includes('dbClient: ScopedPrismaClient'),
      'LeadQualificationService.evaluateSession requires ScopedPrismaClient parameter'
    );

    assert(
      publicSource.includes('LeadQualificationService.evaluateSession(\r\n        scopedDb') ||
      publicSource.includes('LeadQualificationService.evaluateSession(\n        scopedDb') ||
      publicSource.includes('scopedDb,') ||
      publicSource.includes('LeadQualificationService.evaluateSession(scopedDb'),
      'public.ts callers pass scopedDb context to LeadQualificationService'
    );

    assert(
      !publicSource.includes('LeadQualificationService.evaluateSession(\r\n        Number(sessionId),\r\n        undefined') &&
      !publicSource.includes('LeadQualificationService.evaluateSession(\n        Number(sessionId),\n        undefined'),
      'public.ts:488 undefined tenant context completely resolved'
    );

    assert(
      leadsSource.split('\n').length <= 800,
      `src/routes/leads.ts within line-count limits (${leadsSource.split('\n').length} <= 800 lines)`
    );

    assert(
      leadQualSource.split('\n').length <= 800,
      `LeadQualificationService.ts within line-count limits (${leadQualSource.split('\n').length} <= 800 lines)`
    );

    assert(
      realtimeSource.split('\n').length <= 800,
      `RealtimeSessionManager.ts within line-count limits (${realtimeSource.split('\n').length} <= 800 lines)`
    );

    assert(
      publicSource.split('\n').length <= 800,
      `public.ts within line-count limits (${publicSource.split('\n').length} <= 800 lines)`
    );

    // ======================================================
    // Setup Test Data (Tenants, Departments, Users, Sessions)
    // ======================================================
    console.log('\n--- Setup Test Tenancy & Lead Fixtures ---');

    await prisma.tenant.create({
      data: {
        id: TENANT_A_ID,
        name: 'Batch 3A Tenant Alpha',
        slug: SLUG_A,
        status: 'active',
        updatedAt: new Date()
      }
    });

    await prisma.agent.create({
      data: {
        id: `agent-3a-${randomUUID()}`,
        name: 'Agent Batch 3A Alpha',
        tenantId: TENANT_A_ID,
        type: 'general',
        isActive: true,
        updatedAt: new Date()
      }
    });

    await prisma.tenant.create({
      data: {
        id: TENANT_B_ID,
        name: 'Batch 3A Tenant Beta',
        slug: `b3a-beta-${randomUUID().slice(0, 8)}`,
        status: 'active',
        updatedAt: new Date()
      }
    });

    await prisma.department.create({
      data: {
        id: DEPT_A_ID,
        name: 'Sales Dept A',
        status: 'ACTIVE',
        tenantId: TENANT_A_ID,
        updatedAt: new Date()
      }
    });

    await prisma.department.create({
      data: {
        id: DEPT_B_ID,
        name: 'Support Dept B',
        status: 'ACTIVE',
        tenantId: TENANT_A_ID,
        updatedAt: new Date()
      }
    });

    let roleL2 = await prisma.role.findFirst({ where: { level: 'L2_COMPANY' } });
    if (!roleL2) {
      roleL2 = await prisma.role.create({
        data: { name: 'company_admin_3a', description: 'Company Admin', level: 'L2_COMPANY', isSystem: true }
      });
    }

    let roleL3 = await prisma.role.findFirst({ where: { level: 'L3_DEPARTMENT' } });
    if (!roleL3) {
      roleL3 = await prisma.role.create({
        data: { name: 'dept_manager_3a', description: 'Dept Manager', level: 'L3_DEPARTMENT', isSystem: true }
      });
    }

    let roleL4 = await prisma.role.findFirst({ where: { level: 'L4_AGENT', name: 'Agent' } });
    if (!roleL4) {
      roleL4 = await prisma.role.findFirst({ where: { level: 'L4_AGENT' } });
    }

    const hashedPw = await bcrypt.hash('SecurePassword123!', 10);

    userAdminA = await prisma.user.create({
      data: {
        name: 'Admin Tenant A',
        email: `admin_a_${randomUUID().slice(0, 8)}@test.com`,
        password: hashedPw,
        role: 'admin',
        status: 'active',
        tenantId: TENANT_A_ID,
        updatedAt: new Date()
      }
    });

    userAdminB = await prisma.user.create({
      data: {
        name: 'Admin Tenant B',
        email: `admin_b_${randomUUID().slice(0, 8)}@test.com`,
        password: hashedPw,
        role: 'admin',
        status: 'active',
        tenantId: TENANT_B_ID,
        updatedAt: new Date()
      }
    });

    userManagerDeptA = await prisma.user.create({
      data: {
        name: 'Manager Dept A',
        email: `mgr_a_${randomUUID().slice(0, 8)}@test.com`,
        password: hashedPw,
        role: 'manager',
        status: 'active',
        tenantId: TENANT_A_ID,
        departmentId: DEPT_A_ID,
        updatedAt: new Date()
      }
    });

    userAgentA = await prisma.user.create({
      data: {
        name: 'Agent Dept A',
        email: `agent_a_${randomUUID().slice(0, 8)}@test.com`,
        password: hashedPw,
        role: 'agent',
        status: 'active',
        tenantId: TENANT_A_ID,
        departmentId: DEPT_A_ID,
        updatedAt: new Date()
      }
    });

    await prisma.userRole.createMany({
      data: [
        { userId: userAdminA.id, roleId: roleL2!.id, tenantId: TENANT_A_ID },
        { userId: userAdminB.id, roleId: roleL2!.id, tenantId: TENANT_B_ID },
        { userId: userManagerDeptA.id, roleId: roleL3!.id, tenantId: TENANT_A_ID },
        { userId: userAgentA.id, roleId: roleL4!.id, tenantId: TENANT_A_ID }
      ]
    });

    const expiry = new Date(Date.now() + 3600 * 1000);

    tokenAdminA = jwt.sign(
      { userId: userAdminA.id, email: userAdminA.email, role: 'admin', roleLevel: 'L2_COMPANY', tenantId: TENANT_A_ID },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    await prisma.userSession.create({ data: { id: randomUUID(), userId: userAdminA.id, token: tokenAdminA, expiresAt: expiry, isActive: true } });

    tokenAdminB = jwt.sign(
      { userId: userAdminB.id, email: userAdminB.email, role: 'admin', roleLevel: 'L2_COMPANY', tenantId: TENANT_B_ID },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    await prisma.userSession.create({ data: { id: randomUUID(), userId: userAdminB.id, token: tokenAdminB, expiresAt: expiry, isActive: true } });

    tokenManagerDeptA = jwt.sign(
      { userId: userManagerDeptA.id, email: userManagerDeptA.email, role: 'manager', roleLevel: 'L3_DEPARTMENT', tenantId: TENANT_A_ID, departmentId: DEPT_A_ID },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    await prisma.userSession.create({ data: { id: randomUUID(), userId: userManagerDeptA.id, token: tokenManagerDeptA, expiresAt: expiry, isActive: true } });

    tokenAgentA = jwt.sign(
      { userId: userAgentA.id, email: userAgentA.email, role: 'agent', roleLevel: 'L4_AGENT', tenantId: TENANT_A_ID, departmentId: DEPT_A_ID },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    await prisma.userSession.create({ data: { id: randomUUID(), userId: userAgentA.id, token: tokenAgentA, expiresAt: expiry, isActive: true } });

    // Create Visitors
    const visA1 = await prisma.visitor.create({
      data: { secureId: `vis-3a-a1-${randomUUID()}`, tenantId: TENANT_A_ID, lastActivity: new Date(), updatedAt: new Date() }
    });
    const visA2 = await prisma.visitor.create({
      data: { secureId: `vis-3a-a2-${randomUUID()}`, tenantId: TENANT_A_ID, lastActivity: new Date(), updatedAt: new Date() }
    });
    const visB1 = await prisma.visitor.create({
      data: { secureId: `vis-3a-b1-${randomUUID()}`, tenantId: TENANT_B_ID, lastActivity: new Date(), updatedAt: new Date() }
    });

    // Create Visitor Sessions
    sessionA1 = await prisma.visitorSession.create({
      data: {
        secureId: `sess-3a-a1-${randomUUID()}`,
        tenantId: TENANT_A_ID,
        visitorId: visA1.id,
        channel: 'web',
        status: 'COMPLETED',
        startedAt: new Date(Date.now() - 3600000),
        endedAt: new Date(),
        assignedUserId: userAdminA.id,
        updatedAt: new Date()
      }
    });

    sessionA2 = await prisma.visitorSession.create({
      data: {
        secureId: `sess-3a-a2-${randomUUID()}`,
        tenantId: TENANT_A_ID,
        visitorId: visA2.id,
        channel: 'web',
        status: 'COMPLETED',
        startedAt: new Date(Date.now() - 1800000),
        endedAt: new Date(),
        assignedUserId: userAgentA.id,
        updatedAt: new Date()
      }
    });

    sessionB1 = await prisma.visitorSession.create({
      data: {
        secureId: `sess-3a-b1-${randomUUID()}`,
        tenantId: TENANT_B_ID,
        visitorId: visB1.id,
        channel: 'web',
        status: 'COMPLETED',
        startedAt: new Date(Date.now() - 3600000),
        endedAt: new Date(),
        assignedUserId: userAdminB.id,
        updatedAt: new Date()
      }
    });

    // Create Interested Clients
    interestedA1 = await prisma.interestedClient.create({
      data: {
        tenantId: TENANT_A_ID,
        name: 'Alice Alpha',
        email: 'alice@alpha-corp.com',
        phone: '+155501001',
        message: 'Need enterprise quote for 500 agents',
        visitorSessionId: sessionA1.id,
        isDeleted: false,
        createdAt: new Date(),
        updatedAt: new Date()
      }
    });

    interestedA2 = await prisma.interestedClient.create({
      data: {
        tenantId: TENANT_A_ID,
        name: 'Adam Alpha2',
        email: 'adam@alpha-corp.com',
        phone: '+155501002',
        message: 'Looking for voice assistant integration',
        visitorSessionId: sessionA2.id,
        isDeleted: false,
        createdAt: new Date(),
        updatedAt: new Date()
      }
    });

    interestedB1 = await prisma.interestedClient.create({
      data: {
        tenantId: TENANT_B_ID,
        name: 'Bob Beta',
        email: 'bob@beta-corp.com',
        phone: '+155502001',
        message: 'Beta company confidential pricing inquiry',
        visitorSessionId: sessionB1.id,
        isDeleted: false,
        createdAt: new Date(),
        updatedAt: new Date()
      }
    });

    // Create Potential Clients (Qualified Leads)
    potentialA1 = await prisma.potentialClient.create({
      data: {
        tenantId: TENANT_A_ID,
        interestedClientId: interestedA1.id,
        confidenceScore: 88,
        summary: 'High-intent enterprise buyer seeking quote for 500 seats.',
        reasoning: 'Explicit timeline and verified budget authority.',
        keyIntents: ['quote_request', 'enterprise_deployment'],
        evaluatedAt: new Date(),
        isDeleted: false,
        createdAt: new Date(),
        updatedAt: new Date()
      }
    });

    potentialB1 = await prisma.potentialClient.create({
      data: {
        tenantId: TENANT_B_ID,
        interestedClientId: interestedB1.id,
        confidenceScore: 92,
        summary: 'Confidential Beta deal with high urgency.',
        reasoning: 'Immediate purchasing need.',
        keyIntents: ['confidential_rfp'],
        evaluatedAt: new Date(),
        isDeleted: false,
        createdAt: new Date(),
        updatedAt: new Date()
      }
    });

    // Create Leads
    const leadA1 = await prisma.lead.create({
      data: { name: 'Alice Alpha', email: 'alice@alpha-corp.com', tenantId: TENANT_A_ID, visitorSessionId: sessionA1.id, updatedAt: new Date() }
    });
    const leadA2 = await prisma.lead.create({
      data: { name: 'Adam Alpha2', email: 'adam@alpha-corp.com', tenantId: TENANT_A_ID, visitorSessionId: sessionA2.id, updatedAt: new Date() }
    });
    const leadB1 = await prisma.lead.create({
      data: { name: 'Bob Beta', email: 'bob@beta-corp.com', tenantId: TENANT_B_ID, visitorSessionId: sessionB1.id, updatedAt: new Date() }
    });

    // Create Conversation Messages
    await prisma.conversation.create({
      data: {
        tenantId: TENANT_A_ID,
        leadId: leadA1.id,
        visitorSessionId: sessionA1.id,
        interestedClientId: interestedA1.id,
        sender: 'visitor',
        message: 'Hello, we need 500 licenses for our support center.',
        createdAt: new Date(Date.now() - 3500000)
      }
    });

    await prisma.conversation.create({
      data: {
        tenantId: TENANT_A_ID,
        leadId: leadA1.id,
        visitorSessionId: sessionA1.id,
        interestedClientId: interestedA1.id,
        sender: 'ai',
        message: 'I can certainly help you with enterprise licensing options.',
        createdAt: new Date(Date.now() - 3400000)
      }
    });

    await prisma.conversation.create({
      data: {
        tenantId: TENANT_B_ID,
        leadId: leadB1.id,
        visitorSessionId: sessionB1.id,
        interestedClientId: interestedB1.id,
        sender: 'visitor',
        message: 'Beta proprietary conversation message.',
        createdAt: new Date(Date.now() - 3500000)
      }
    });

    console.log('  ✓ Test tenants, users, sessions, leads, and transcripts initialized');

    // ======================================================
    // 1. Cross-Tenant Lead Listing Isolation (Interested Clients)
    // ======================================================
    console.log('\n--- 1. Cross-Tenant Lead Listing Isolation (Interested Clients) ---');

    const resListA = await app.inject({
      method: 'GET',
      url: '/api/leads/interested',
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });
    assert(resListA.statusCode === 200, 'GET /api/leads/interested returns 200 OK for Admin A');
    const bodyListA = JSON.parse(resListA.payload);
    const namesA = bodyListA.data.map((l: any) => l.name);
    assert(namesA.includes('Alice Alpha'), 'Tenant A list includes Tenant A lead (Alice Alpha)');
    assert(namesA.includes('Adam Alpha2'), 'Tenant A list includes Tenant A lead (Adam Alpha2)');
    assert(!namesA.includes('Bob Beta'), 'Tenant A list STRICTLY EXCLUDES Tenant B lead (Bob Beta) under PostgreSQL RLS');

    const resListB = await app.inject({
      method: 'GET',
      url: '/api/leads/interested',
      headers: { authorization: `Bearer ${tokenAdminB}` }
    });
    assert(resListB.statusCode === 200, 'GET /api/leads/interested returns 200 OK for Admin B');
    const bodyListB = JSON.parse(resListB.payload);
    const namesB = bodyListB.data.map((l: any) => l.name);
    assert(namesB.includes('Bob Beta'), 'Tenant B list includes Tenant B lead (Bob Beta)');
    assert(!namesB.includes('Alice Alpha') && !namesB.includes('Adam Alpha2'), 'Tenant B list STRICTLY EXCLUDES Tenant A leads');

    // Cross-tenant query param injection attempt
    const resListInject = await app.inject({
      method: 'GET',
      url: `/api/leads/interested?tenantId=${TENANT_B_ID}`,
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });
    assert(resListInject.statusCode === 200, 'Admin A request with ?tenantId=TENANT_B succeeds with 200');
    const bodyInject = JSON.parse(resListInject.payload);
    const namesInject = bodyInject.data.map((l: any) => l.name);
    assert(!namesInject.includes('Bob Beta'), 'Admin A query injection ?tenantId=TENANT_B yields ZERO Tenant B records (RLS enforced)');

    // ======================================================
    // 2. Cross-Tenant Potential Clients (AI Qualified Leads)
    // ======================================================
    console.log('\n--- 2. Cross-Tenant Potential Clients (AI Qualified Leads) ---');

    const resPotA = await app.inject({
      method: 'GET',
      url: '/api/leads/potential',
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });
    assert(resPotA.statusCode === 200, 'GET /api/leads/potential returns 200 OK for Admin A');
    const bodyPotA = JSON.parse(resPotA.payload);
    assert(bodyPotA.data.some((p: any) => p.id === potentialA1.id), 'Admin A potential leads include Tenant A qualification');
    assert(!bodyPotA.data.some((p: any) => p.id === potentialB1.id), 'Admin A potential leads STRICTLY EXCLUDE Tenant B qualification under RLS');

    const resPotB = await app.inject({
      method: 'GET',
      url: '/api/leads/potential',
      headers: { authorization: `Bearer ${tokenAdminB}` }
    });
    assert(resPotB.statusCode === 200, 'GET /api/leads/potential returns 200 OK for Admin B');
    const bodyPotB = JSON.parse(resPotB.payload);
    assert(bodyPotB.data.some((p: any) => p.id === potentialB1.id), 'Admin B potential leads include Tenant B qualification');
    assert(!bodyPotB.data.some((p: any) => p.id === potentialA1.id), 'Admin B potential leads STRICTLY EXCLUDE Tenant A qualification');

    // ======================================================
    // 3. Direct Lead Transcript Lookup & IDOR Rejection
    // ======================================================
    console.log('\n--- 3. Direct Lead Transcript Lookup & IDOR Rejection ---');

    const resConvA = await app.inject({
      method: 'GET',
      url: `/api/leads/${interestedA1.id}/conversations`,
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });
    assert(resConvA.statusCode === 200, 'Authorized GET /api/leads/:id/conversations returns 200 OK');
    const bodyConvA = JSON.parse(resConvA.payload);
    assert(bodyConvA.data.client.id === interestedA1.id, 'Returned client ID matches requested ID');
    assert(Array.isArray(bodyConvA.data.conversations) && bodyConvA.data.conversations.length === 2, 'Transcript messages returned for Tenant A lead');

    // IDOR: Admin B attempts to read Tenant A lead transcript
    const resIdorB = await app.inject({
      method: 'GET',
      url: `/api/leads/${interestedA1.id}/conversations`,
      headers: { authorization: `Bearer ${tokenAdminB}` }
    });
    assert(resIdorB.statusCode === 404, 'Admin B cross-tenant transcript request rejected with 404 Not Found (IDOR prevented by RLS)');

    // ======================================================
    // 4. Role Authorization & Atomic Soft-Delete
    // ======================================================
    console.log('\n--- 4. Role Authorization & Atomic Soft-Delete ---');

    // 4a. L4 Agent delete attempt rejected with 403 Forbidden
    const resAgentDelInt = await app.inject({
      method: 'DELETE',
      url: `/api/leads/interested/${interestedA2.id}`,
      headers: { authorization: `Bearer ${tokenAgentA}` }
    });
    assert(resAgentDelInt.statusCode === 403, 'L4 Agent DELETE /api/leads/interested/:id rejected with 403 Forbidden');

    const resAgentDelPot = await app.inject({
      method: 'DELETE',
      url: `/api/leads/potential/${potentialA1.id}`,
      headers: { authorization: `Bearer ${tokenAgentA}` }
    });
    assert(resAgentDelPot.statusCode === 403, 'L4 Agent DELETE /api/leads/potential/:id rejected with 403 Forbidden');

    // 4b. Cross-tenant delete attempt returns 404
    const resCrossDel = await app.inject({
      method: 'DELETE',
      url: `/api/leads/interested/${interestedA2.id}`,
      headers: { authorization: `Bearer ${tokenAdminB}` }
    });
    assert(resCrossDel.statusCode === 404, 'Cross-tenant DELETE attempt returns 404 Not Found');

    // Verify record was NOT deleted by cross-tenant attempt
    const verifyUntouched = await prisma.interestedClient.findUnique({ where: { id: interestedA2.id } });
    assert(verifyUntouched?.isDeleted === false, 'Tenant A lead remains intact after cross-tenant delete attempt');

    // 4c. Authorized L2 Admin A deletes interested lead with atomic cascade
    const resAuthDel = await app.inject({
      method: 'DELETE',
      url: `/api/leads/interested/${interestedA1.id}`,
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });
    assert(resAuthDel.statusCode === 200, 'Authorized L2 Admin A DELETE /api/leads/interested/:id returns 200 OK');

    // Verify database state: both InterestedClient and associated PotentialClient are soft-deleted
    const checkIntA1 = await prisma.interestedClient.findUnique({ where: { id: interestedA1.id } });
    assert(checkIntA1?.isDeleted === true, 'Database confirms InterestedClient isDeleted = true');

    const checkPotA1 = await prisma.potentialClient.findUnique({ where: { interestedClientId: interestedA1.id } });
    assert(checkPotA1?.isDeleted === true, 'Database confirms associated PotentialClient cascaded to isDeleted = true');

    // Verify subsequent list excludes soft-deleted lead
    const resListAfterDel = await app.inject({
      method: 'GET',
      url: '/api/leads/interested',
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });
    const bodyAfterDel = JSON.parse(resListAfterDel.payload);
    assert(!bodyAfterDel.data.some((l: any) => l.id === interestedA1.id), 'Soft-deleted lead excluded from GET /api/leads/interested');

    // ======================================================
    // 5. LeadQualificationService Security Boundaries
    // ======================================================
    console.log('\n--- 5. LeadQualificationService Security Boundaries ---');

    // 5a. Missing dbClient fails closed
    const resNoClient = await LeadQualificationService.evaluateSession(
      null as any,
      sessionA2.id,
      TENANT_A_ID
    );
    assert(resNoClient.evaluated === false, 'Missing ScopedPrismaClient fails closed (evaluated: false)');
    assert(resNoClient.reason === 'unauthorized_missing_db_client', 'Accurate reason returned: unauthorized_missing_db_client');

    // 5b. Missing tenantId fails closed
    const scopedDbA = createScopedPrismaClient({ tenantId: TENANT_A_ID, roleLevel: 'PUBLIC_WIDGET' }, prismaApp);
    const resNoTenant = await LeadQualificationService.evaluateSession(
      scopedDbA,
      sessionA2.id,
      ''
    );
    assert(resNoTenant.evaluated === false, 'Missing tenantId fails closed (evaluated: false)');
    assert(resNoTenant.reason === 'missing_tenant_id', 'Accurate reason returned: missing_tenant_id');

    // 5c. Missing sessionId fails closed
    const resNoSession = await LeadQualificationService.evaluateSession(
      scopedDbA,
      0,
      TENANT_A_ID
    );
    assert(resNoSession.evaluated === false, 'Missing visitorSessionId fails closed (evaluated: false)');

    // 5d. Cross-tenant boundary: Tenant A client cannot evaluate Tenant B session
    const resCrossEval = await LeadQualificationService.evaluateSession(
      scopedDbA,
      sessionB1.id,
      TENANT_A_ID,
      interestedB1.id
    );
    assert(resCrossEval.evaluated === false, 'Tenant A scoped client cannot evaluate Tenant B interested client (fails closed under RLS)');

    // Verify Tenant B lead was NOT modified by Tenant A scoped client
    const verifyPotB1 = await prisma.potentialClient.findUnique({ where: { interestedClientId: interestedB1.id } });
    assert(verifyPotB1?.tenantId === TENANT_B_ID, 'Tenant B potential lead remains strictly isolated in Tenant B');

    // 5e. Negative Test: Public caller with Tenant A widget attempts to supply Tenant B's visitorSessionId
    const resPublicCrossLead = await app.inject({
      method: 'POST',
      url: '/api/public/lead',
      payload: {
        slug: SLUG_A,
        name: 'Attacker Impersonator',
        email: 'attacker@evil.com',
        sessionId: sessionB1.id,
        message: 'Attempting to link foreign session'
      }
    });
    assert(resPublicCrossLead.statusCode === 200, 'Public lead submission accepted with status 200');
    const createdLeadA = await prisma.lead.findFirst({
      where: { email: 'attacker@evil.com', tenantId: TENANT_A_ID }
    });
    assert(createdLeadA !== null, 'Lead created in Tenant A');
    assert(createdLeadA?.visitorSessionId === null, 'Foreign Tenant B visitorSessionId rejected and NOT associated to Tenant A lead');

    // Verify Tenant B session's conversations remain untouched
    const convBCheck = await prisma.conversation.findMany({
      where: { visitorSessionId: sessionB1.id }
    });
    assert(!convBCheck.some(c => c.interestedClientId === createdLeadA?.id), 'Foreign Tenant B conversations not linked to Tenant A lead');

  } catch (err) {
    console.error('Test execution error:', err);
    failed++;
  } finally {
    // Teardown Test Data
    console.log('\n--- CLEANING UP TEST FIXTURES ---');
    try {
      await prisma.agent.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
      await prisma.potentialClient.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
      await prisma.lead.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
      await prisma.conversation.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
      await prisma.interestedClient.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
      await prisma.visitorSession.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
      await prisma.visitor.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
      await prisma.userSession.deleteMany({ where: { user: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } } }).catch(() => {});
      await prisma.userRole.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
      await prisma.user.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
      await prisma.department.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
      await prisma.tenant.deleteMany({ where: { id: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
      await prisma.tenant.deleteMany({ where: { slug: 'b3a-alpha-slug-test' } }).catch(() => {});
      console.log('  ✓ Test fixtures cleaned up successfully');
    } catch (cleanupErr) {
      console.error('Error during cleanup:', cleanupErr);
    }

    if (app) {
      await app.close();
    }
    await prisma.$disconnect();
    await prismaApp.$disconnect();
    await prismaAuth.$disconnect();

    console.log(`\n======================================================`);
    console.log(`Test Results: ${passed} PASSED, ${failed} FAILED`);
    console.log(`======================================================\n`);

    process.exit(failed > 0 ? 1 : 0);
  }
}

runTests().catch(err => {
  console.error('Unhandled test suite error:', err);
  process.exit(1);
});
