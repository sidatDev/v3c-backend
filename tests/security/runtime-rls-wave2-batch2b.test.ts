/**
 * V3C P0 — Task 03L: Wave 2 Batch 2B Security & Runtime RLS Acceptance Test Suite
 *
 * Verifies that src/routes/conversations.ts strictly enforces least-privileged
 * database access via request.prisma (v3c_app role under FORCE ROW LEVEL SECURITY)
 * with zero unrestricted superuser Prisma imports or fallbacks.
 */

import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import fs from 'fs';
import path from 'path';
import app from '../../src/app';
import prisma, { prismaApp, prismaAuth } from '../../src/lib/prisma';
import { createScopedPrismaClient } from '../../src/lib/prismaScoped';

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
  console.log('=== V3C P0 — Task 03L: Wave 2 Batch 2B Security Test Suite ===\n');

  const TENANT_A_ID = `t-2b-a-${randomUUID()}`;
  const TENANT_B_ID = `t-2b-b-${randomUUID()}`;
  const DEPT_A_ID = `dept-2b-a-${randomUUID()}`;
  const DEPT_B_ID = `dept-2b-b-${randomUUID()}`;

  let userAdminA: any;
  let userAdminB: any;
  let userManagerDeptA: any;
  let userManagerDeptB: any;
  let userAgentA: any;

  let tokenAdminA: string;
  let tokenAdminB: string;
  let tokenManagerDeptA: string;
  let tokenManagerDeptB: string;
  let tokenAgentA: string;

  let agentA: any;
  let agentB: any;

  let sessionA1: any;
  let sessionA2: any;
  let sessionADeptB: any;
  let sessionB1: any;
  let sessionToDelete: any;

  try {
    await app.ready();

    // 1. Create Tenants
    await prisma.tenant.create({
      data: {
        id: TENANT_A_ID,
        name: 'Batch 2B Tenant Alpha',
        slug: `b2b-alpha-${randomUUID().slice(0, 8)}`,
        status: 'active',
        updatedAt: new Date()
      }
    });

    await prisma.tenant.create({
      data: {
        id: TENANT_B_ID,
        name: 'Batch 2B Tenant Beta',
        slug: `b2b-beta-${randomUUID().slice(0, 8)}`,
        status: 'active',
        updatedAt: new Date()
      }
    });

    // 2. Create Departments in Tenant A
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

    // 3. Create Users & Roles
    const permView = await prisma.permission.findFirst({ where: { resource: 'conversations', action: 'view' } });
    const permManage = await prisma.permission.findFirst({ where: { resource: 'conversations', action: 'manage' } });

    let roleL2 = await prisma.role.findFirst({ where: { level: 'L2_COMPANY' } });
    if (!roleL2) {
      roleL2 = await prisma.role.create({
        data: { name: 'company_admin_2b', description: 'Company Admin', level: 'L2_COMPANY', isSystem: true }
      });
    }
    let roleL3 = await prisma.role.findFirst({ where: { level: 'L3_DEPARTMENT' } });
    if (!roleL3) {
      roleL3 = await prisma.role.create({
        data: { name: 'dept_manager_2b', description: 'Dept Manager', level: 'L3_DEPARTMENT', isSystem: true }
      });
    }
    let roleL4 = await prisma.role.findFirst({ where: { level: 'L4_AGENT' } });
    if (!roleL4) {
      roleL4 = await prisma.role.create({
        data: { name: 'agent_2b', description: 'Agent', level: 'L4_AGENT', isSystem: true }
      });
    }

    if (permView && roleL2) {
      await prisma.rolePermission.upsert({
        where: { roleId_permissionId: { roleId: roleL2.id, permissionId: permView.id } },
        update: {},
        create: { roleId: roleL2.id, permissionId: permView.id }
      }).catch(() => {});
    }
    if (permManage && roleL2) {
      await prisma.rolePermission.upsert({
        where: { roleId_permissionId: { roleId: roleL2.id, permissionId: permManage.id } },
        update: {},
        create: { roleId: roleL2.id, permissionId: permManage.id }
      }).catch(() => {});
    }
    if (permView && roleL3) {
      await prisma.rolePermission.upsert({
        where: { roleId_permissionId: { roleId: roleL3.id, permissionId: permView.id } },
        update: {},
        create: { roleId: roleL3.id, permissionId: permView.id }
      }).catch(() => {});
    }
    if (permManage && roleL3) {
      await prisma.rolePermission.upsert({
        where: { roleId_permissionId: { roleId: roleL3.id, permissionId: permManage.id } },
        update: {},
        create: { roleId: roleL3.id, permissionId: permManage.id }
      }).catch(() => {});
    }
    if (permView && roleL4) {
      await prisma.rolePermission.upsert({
        where: { roleId_permissionId: { roleId: roleL4.id, permissionId: permView.id } },
        update: {},
        create: { roleId: roleL4.id, permissionId: permView.id }
      }).catch(() => {});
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
        email: `mgr_dept_a_${randomUUID().slice(0, 8)}@test.com`,
        password: hashedPw,
        role: 'manager',
        status: 'active',
        tenantId: TENANT_A_ID,
        departmentId: DEPT_A_ID,
        updatedAt: new Date()
      }
    });

    userManagerDeptB = await prisma.user.create({
      data: {
        name: 'Manager Dept B',
        email: `mgr_dept_b_${randomUUID().slice(0, 8)}@test.com`,
        password: hashedPw,
        role: 'manager',
        status: 'active',
        tenantId: TENANT_A_ID,
        departmentId: DEPT_B_ID,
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
        { userId: userAdminA.id, roleId: roleL2.id, tenantId: TENANT_A_ID },
        { userId: userAdminB.id, roleId: roleL2.id, tenantId: TENANT_B_ID },
        { userId: userManagerDeptA.id, roleId: roleL3.id, tenantId: TENANT_A_ID },
        { userId: userManagerDeptB.id, roleId: roleL3.id, tenantId: TENANT_A_ID },
        { userId: userAgentA.id, roleId: roleL4.id, tenantId: TENANT_A_ID },
      ]
    });

    // 4. Generate Tokens & Active UserSessions
    const expiry = new Date(Date.now() + 3600 * 1000);

    tokenAdminA = jwt.sign(
      { userId: userAdminA.id, email: userAdminA.email, role: 'admin', roleLevel: 'L2_COMPANY', tenantId: TENANT_A_ID, permissions: ['conversations:view', 'conversations:manage'] },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    await prisma.userSession.create({ data: { id: randomUUID(), userId: userAdminA.id, token: tokenAdminA, expiresAt: expiry, isActive: true } });

    tokenAdminB = jwt.sign(
      { userId: userAdminB.id, email: userAdminB.email, role: 'admin', roleLevel: 'L2_COMPANY', tenantId: TENANT_B_ID, permissions: ['conversations:view', 'conversations:manage'] },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    await prisma.userSession.create({ data: { id: randomUUID(), userId: userAdminB.id, token: tokenAdminB, expiresAt: expiry, isActive: true } });

    tokenManagerDeptA = jwt.sign(
      { userId: userManagerDeptA.id, email: userManagerDeptA.email, role: 'manager', roleLevel: 'L3_DEPARTMENT', tenantId: TENANT_A_ID, departmentId: DEPT_A_ID, permissions: ['conversations:view', 'conversations:manage'] },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    await prisma.userSession.create({ data: { id: randomUUID(), userId: userManagerDeptA.id, token: tokenManagerDeptA, expiresAt: expiry, isActive: true } });

    tokenManagerDeptB = jwt.sign(
      { userId: userManagerDeptB.id, email: userManagerDeptB.email, role: 'manager', roleLevel: 'L3_DEPARTMENT', tenantId: TENANT_A_ID, departmentId: DEPT_B_ID, permissions: ['conversations:view', 'conversations:manage'] },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    await prisma.userSession.create({ data: { id: randomUUID(), userId: userManagerDeptB.id, token: tokenManagerDeptB, expiresAt: expiry, isActive: true } });

    tokenAgentA = jwt.sign(
      { userId: userAgentA.id, email: userAgentA.email, role: 'agent', roleLevel: 'L4_AGENT', tenantId: TENANT_A_ID, departmentId: DEPT_A_ID, permissions: ['conversations:view'] },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    await prisma.userSession.create({ data: { id: randomUUID(), userId: userAgentA.id, token: tokenAgentA, expiresAt: expiry, isActive: true } });

    // 5. Create AI Agents
    agentA = await prisma.agent.create({
      data: {
        id: `agent-2b-a-${randomUUID()}`,
        name: 'AI Agent Alpha',
        tenantId: TENANT_A_ID,
        updatedAt: new Date()
      }
    });

    agentB = await prisma.agent.create({
      data: {
        id: `agent-2b-b-${randomUUID()}`,
        name: 'AI Agent Beta',
        tenantId: TENANT_B_ID,
        updatedAt: new Date()
      }
    });

    // 6. Create Visitor Sessions & Transcripts
    const visA1 = await prisma.visitor.create({
      data: { secureId: `vis-2b-a1-${randomUUID()}`, tenantId: TENANT_A_ID, lastActivity: new Date(), updatedAt: new Date() }
    });
    sessionA1 = await prisma.visitorSession.create({
      data: {
        secureId: `sess-2b-a1-${randomUUID()}`,
        channel: 'chat',
        tenantId: TENANT_A_ID,
        visitorId: visA1.id,
        aiAgentId: agentA.id,
        agentId: userAgentA.id,
        assignedUserId: userAgentA.id,
        updatedAt: new Date()
      }
    });
    const leadA1 = await prisma.lead.create({
      data: { name: 'Customer Alpha One', email: 'cust_a1@company.com', tenantId: TENANT_A_ID, visitorSessionId: sessionA1.id, updatedAt: new Date() }
    });
    await prisma.conversation.create({
      data: {
        leadId: leadA1.id,
        tenantId: TENANT_A_ID,
        visitorSessionId: sessionA1.id,
        aiAgentId: agentA.id,
        sender: 'visitor',
        message: 'Looking for Enterprise license pricing details'
      }
    });
    await prisma.conversation.create({
      data: {
        leadId: leadA1.id,
        tenantId: TENANT_A_ID,
        visitorSessionId: sessionA1.id,
        aiAgentId: agentA.id,
        sender: 'ai',
        message: 'Our Enterprise license starts at PKR 100,000 per month.'
      }
    });

    // Session A2 in Tenant A (Dept A)
    const visA2 = await prisma.visitor.create({
      data: { secureId: `vis-2b-a2-${randomUUID()}`, tenantId: TENANT_A_ID, lastActivity: new Date(), updatedAt: new Date() }
    });
    sessionA2 = await prisma.visitorSession.create({
      data: {
        secureId: `sess-2b-a2-${randomUUID()}`,
        channel: 'voice',
        tenantId: TENANT_A_ID,
        visitorId: visA2.id,
        aiAgentId: agentA.id,
        agentId: userManagerDeptA.id,
        updatedAt: new Date()
      }
    });
    const leadA2 = await prisma.lead.create({
      data: { name: 'Customer Alpha Two', email: 'cust_a2@company.com', tenantId: TENANT_A_ID, visitorSessionId: sessionA2.id, updatedAt: new Date() }
    });
    await prisma.conversation.create({
      data: {
        leadId: leadA2.id,
        tenantId: TENANT_A_ID,
        visitorSessionId: sessionA2.id,
        aiAgentId: agentA.id,
        sender: 'visitor',
        message: 'Voice call about product deployment requirements'
      }
    });

    // Session A in Dept B
    const visADeptB = await prisma.visitor.create({
      data: { secureId: `vis-2b-adeptb-${randomUUID()}`, tenantId: TENANT_A_ID, lastActivity: new Date(), updatedAt: new Date() }
    });
    sessionADeptB = await prisma.visitorSession.create({
      data: {
        secureId: `sess-2b-adeptb-${randomUUID()}`,
        channel: 'chat',
        tenantId: TENANT_A_ID,
        visitorId: visADeptB.id,
        aiAgentId: agentA.id,
        agentId: userManagerDeptB.id,
        updatedAt: new Date()
      }
    });
    const leadADeptB = await prisma.lead.create({
      data: { name: 'Support Client B', email: 'support_client_b@test.com', tenantId: TENANT_A_ID, visitorSessionId: sessionADeptB.id, updatedAt: new Date() }
    });
    await prisma.conversation.create({
      data: {
        leadId: leadADeptB.id,
        tenantId: TENANT_A_ID,
        visitorSessionId: sessionADeptB.id,
        aiAgentId: agentA.id,
        sender: 'visitor',
        message: 'Need help resolving support ticket #9872'
      }
    });

    // Session B1 in Tenant B (also mentions "Enterprise")
    const visB1 = await prisma.visitor.create({
      data: { secureId: `vis-2b-b1-${randomUUID()}`, tenantId: TENANT_B_ID, lastActivity: new Date(), updatedAt: new Date() }
    });
    sessionB1 = await prisma.visitorSession.create({
      data: {
        secureId: `sess-2b-b1-${randomUUID()}`,
        channel: 'chat',
        tenantId: TENANT_B_ID,
        visitorId: visB1.id,
        aiAgentId: agentB.id,
        agentId: userAdminB.id,
        updatedAt: new Date()
      }
    });
    const leadB1 = await prisma.lead.create({
      data: { name: 'Customer Beta One', email: 'cust_b1@foreign.com', tenantId: TENANT_B_ID, visitorSessionId: sessionB1.id, updatedAt: new Date() }
    });
    await prisma.conversation.create({
      data: {
        leadId: leadB1.id,
        tenantId: TENANT_B_ID,
        visitorSessionId: sessionB1.id,
        aiAgentId: agentB.id,
        sender: 'visitor',
        message: 'Inquiring about Enterprise SLA guarantees for Tenant Beta'
      }
    });

    // Session to delete in Tenant A
    const visDel = await prisma.visitor.create({
      data: { secureId: `vis-2b-del-${randomUUID()}`, tenantId: TENANT_A_ID, lastActivity: new Date(), updatedAt: new Date() }
    });
    sessionToDelete = await prisma.visitorSession.create({
      data: {
        secureId: `sess-2b-del-${randomUUID()}`,
        channel: 'chat',
        tenantId: TENANT_A_ID,
        visitorId: visDel.id,
        aiAgentId: agentA.id,
        agentId: userAdminA.id,
        updatedAt: new Date()
      }
    });
    const leadDel = await prisma.lead.create({
      data: { name: 'Disposable Lead', email: 'del_lead@test.com', tenantId: TENANT_A_ID, visitorSessionId: sessionToDelete.id, updatedAt: new Date() }
    });
    await prisma.conversation.create({
      data: {
        leadId: leadDel.id,
        tenantId: TENANT_A_ID,
        visitorSessionId: sessionToDelete.id,
        aiAgentId: agentA.id,
        sender: 'visitor',
        message: 'This message is scheduled for deletion'
      }
    });

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 1: Tenant-Specific Conversation Listing (GET /api/conversations)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('[Test 1] Tenant-Specific Conversation Listing');
    const resA = await app.inject({
      method: 'GET',
      url: '/api/conversations',
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });

    assert(resA.statusCode === 200, 'GET /api/conversations returns 200 OK for Tenant A Admin');
    const bodyA = JSON.parse(resA.body);
    const sessionIdsA = bodyA.data.map((s: any) => s.id);

    assert(sessionIdsA.includes(sessionA1.id), 'Tenant A listing contains Tenant A Session 1');
    assert(sessionIdsA.includes(sessionA2.id), 'Tenant A listing contains Tenant A Session 2');
    assert(!sessionIdsA.includes(sessionB1.id), 'Tenant A listing STRICTLY EXCLUDES Tenant B Session 1');

    // Tenant B view
    const resB = await app.inject({
      method: 'GET',
      url: '/api/conversations',
      headers: { authorization: `Bearer ${tokenAdminB}` }
    });

    assert(resB.statusCode === 200, 'GET /api/conversations returns 200 OK for Tenant B Admin');
    const bodyB = JSON.parse(resB.body);
    const sessionIdsB = bodyB.data.map((s: any) => s.id);

    assert(sessionIdsB.includes(sessionB1.id), 'Tenant B listing contains Tenant B Session 1');
    assert(!sessionIdsB.includes(sessionA1.id), 'Tenant B listing STRICTLY EXCLUDES Tenant A Session 1');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 2: Cross-Tenant Search Isolation
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 2] Cross-Tenant Search Isolation');
    const resSearch = await app.inject({
      method: 'GET',
      url: '/api/conversations?search=Enterprise',
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });

    assert(resSearch.statusCode === 200, 'Search query returns 200 OK');
    const bodySearch = JSON.parse(resSearch.body);
    const foundIds = bodySearch.data.map((s: any) => s.id);

    assert(foundIds.includes(sessionA1.id), 'Search returns matching Tenant A Session 1');
    assert(!foundIds.includes(sessionB1.id), 'Search STRICTLY EXCLUDES matching Tenant B Session 1 under RLS');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 3: CSV Export Scoped to Tenant
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 3] CSV Export Isolation');
    const resCsv = await app.inject({
      method: 'GET',
      url: '/api/conversations/export-csv',
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });

    assert(resCsv.statusCode === 200, 'Export CSV returns 200 OK');
    assert(resCsv.headers['content-type']?.includes('text/csv'), 'Content-Type is text/csv');
    const csv = resCsv.body;

    assert(csv.includes(String(sessionA1.id)), 'CSV contains Tenant A Session 1 ID');
    assert(csv.includes('cust_a1@company.com'), 'CSV contains Tenant A lead email');
    assert(!csv.includes(String(sessionB1.id)), 'CSV STRICTLY EXCLUDES Tenant B Session 1 ID');
    assert(!csv.includes('cust_b1@foreign.com'), 'CSV STRICTLY EXCLUDES Tenant B lead email');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 4: Direct IDOR Access Rejection (GET /api/conversations/:id)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 4] Direct IDOR Access Rejection');
    const resIdor = await app.inject({
      method: 'GET',
      url: `/api/conversations/${sessionB1.id}`,
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });

    assert(resIdor.statusCode === 404, 'Direct access to foreign tenant session returns 404 Not Found');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 5: L3 Department Manager Isolation
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 5] L3 Department Manager Isolation');
    const resListDeptA = await app.inject({
      method: 'GET',
      url: '/api/conversations',
      headers: { authorization: `Bearer ${tokenManagerDeptA}` }
    });

    assert(resListDeptA.statusCode === 200, 'Manager Dept A list returns 200 OK');
    const bodyListDeptA = JSON.parse(resListDeptA.body);
    const sessionIdsDeptA = bodyListDeptA.data.map((s: any) => s.id);

    assert(sessionIdsDeptA.includes(sessionA1.id), 'Manager Dept A sees Dept A Session 1');
    assert(!sessionIdsDeptA.includes(sessionADeptB.id), 'Manager Dept A CANNOT see Dept B Session');

    // Direct GET
    const resDirectDept = await app.inject({
      method: 'GET',
      url: `/api/conversations/${sessionADeptB.id}`,
      headers: { authorization: `Bearer ${tokenManagerDeptA}` }
    });

    assert(resDirectDept.statusCode === 404, 'Manager Dept A direct GET of Dept B session returns 404 Not Found');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 6: L4 Human Agent Deletion Rejection (403 Forbidden)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 6] L4 Deletion Rejection');
    const resDelAgent = await app.inject({
      method: 'DELETE',
      url: `/api/conversations/${sessionA1.id}`,
      headers: { authorization: `Bearer ${tokenAgentA}` }
    });

    assert(resDelAgent.statusCode === 403, 'L4 Agent DELETE request is rejected with 403 Forbidden');
    const bodyDelAgent = JSON.parse(resDelAgent.body);
    assert(bodyDelAgent.message.includes('Agents cannot delete conversations'), 'Accurate privilege denial error message returned');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 7: Cross-Tenant Deletion Rejection
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 7] Cross-Tenant Deletion Rejection');
    const resDelCross = await app.inject({
      method: 'DELETE',
      url: `/api/conversations/${sessionB1.id}`,
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });

    assert(resDelCross.statusCode === 404, 'Cross-tenant DELETE attempt returns 404 Not Found');

    const checkB = await prisma.visitorSession.findUnique({ where: { id: sessionB1.id } });
    assert(checkB !== null, 'Tenant B session remains intact in database');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 8: Authorized L2 Deletion with Cascaded Cleanup under $scopedTransaction
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 8] Authorized L2 Deletion with Atomic Cascade');
    const resDelL2 = await app.inject({
      method: 'DELETE',
      url: `/api/conversations/${sessionToDelete.id}`,
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });

    assert(resDelL2.statusCode === 200, 'Authorized L2 DELETE returns 200 OK');
    const bodyDelL2 = JSON.parse(resDelL2.body);
    assert(bodyDelL2.status === 'success', 'Response status is success');

    const deletedSession = await prisma.visitorSession.findUnique({ where: { id: sessionToDelete.id } });
    assert(deletedSession === null, 'VisitorSession was deleted from database');

    const orphanedMessages = await prisma.conversation.findMany({ where: { visitorSessionId: sessionToDelete.id } });
    assert(orphanedMessages.length === 0, 'All linked Conversation messages were cascaded and deleted');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 9: Atomic Transaction Rollback on Error
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 9] Atomic Rollback under $scopedTransaction');
    const scopedClient = createScopedPrismaClient({
      tenantId: TENANT_A_ID,
      roleLevel: 'L2_COMPANY'
    });

    let rollbackTriggered = false;
    try {
      await scopedClient.$scopedTransaction(async (tx: any) => {
        await tx.conversation.create({
          data: {
            tenantId: TENANT_A_ID,
            visitorSessionId: sessionA1.id,
            aiAgentId: agentA.id,
            leadId: (await tx.lead.findFirst({ where: { visitorSessionId: sessionA1.id } })).id,
            sender: 'visitor',
            message: 'Temporary message to be rolled back'
          }
        });

        throw new Error('Simulated transaction failure for rollback verification');
      });
    } catch (err: any) {
      rollbackTriggered = err.message.includes('Simulated transaction failure');
    }

    assert(rollbackTriggered, 'Exception successfully raised inside $scopedTransaction');

    const rolledBackMsg = await prisma.conversation.findFirst({
      where: { message: 'Temporary message to be rolled back' }
    });
    assert(rolledBackMsg === null, 'Rolled-back message does NOT exist in database (Atomic Rollback Confirmed)');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 10: Static Code Audit: Zero Global Prisma in conversations.ts
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 10] Static Code Audit: routes/conversations.ts');
    const filePath = path.resolve(__dirname, '../../src/routes/conversations.ts');
    const code = fs.readFileSync(filePath, 'utf8');

    assert(!code.includes("import prisma from '../lib/prisma'"), 'Zero global prisma imports in conversations.ts');
    assert(!code.includes("import prisma from '../../lib/prisma'"), 'Zero relative global prisma imports');
    assert(!code.includes('prisma.visitorSession'), 'Zero calls to global prisma.visitorSession');
    assert(!code.includes('prisma.conversation'), 'Zero calls to global prisma.conversation');
    assert(code.includes('db.visitorSession'), 'Route executes operations via db.visitorSession (request.prisma)');
    assert(code.includes('db.$scopedTransaction'), 'Route uses db.$scopedTransaction for atomic deletions');

  } catch (err: any) {
    console.error('Unhandled test suite error:', err);
    failed++;
  } finally {
    console.log('\n--- CLEANING UP TEST FIXTURES ---');
    await prisma.conversation.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
    await prisma.lead.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
    await prisma.visitorSession.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
    await prisma.visitor.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
    await prisma.agent.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
    await prisma.department.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
    await prisma.userSession.deleteMany({ where: { User: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
    await prisma.tenant.deleteMany({ where: { id: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});

    if (app) {
      await app.close();
    }
    await prisma.$disconnect();
    await prismaApp.$disconnect();
    await prismaAuth.$disconnect();

    console.log(`\n======================================================`);
    console.log(`Test Results: ${passed} PASSED, ${failed} FAILED`);
    console.log(`======================================================`);

    process.exit(failed > 0 ? 1 : 0);
  }
}

runTests();
