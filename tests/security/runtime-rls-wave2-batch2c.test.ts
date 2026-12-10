/**
 * V3C P0 — Task 03N: Wave 2 Batch 2C Security & Runtime RLS Acceptance Test Suite
 *
 * Verifies that src/routes/inbox.ts strictly enforces least-privileged
 * database access via request.prisma (v3c_app role under FORCE ROW LEVEL SECURITY),
 * uses prismaAuth (v3c_auth) for WebSocket authentication, and guarantees
 * first-accept concurrency locking (11.3-09) during human takeover.
 */

import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import fs from 'fs';
import path from 'path';
import WebSocket from 'ws';
import app from '../../src/app';
import prisma, { prismaApp, prismaAuth } from '../../src/lib/prisma';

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
  console.log('=== V3C P0 — Task 03N: Wave 2 Batch 2C Security Test Suite ===\n');

  const TENANT_A_ID = `t-2c-a-${randomUUID()}`;
  const TENANT_B_ID = `t-2c-b-${randomUUID()}`;
  const DEPT_A_ID = `dept-2c-a-${randomUUID()}`;
  const DEPT_B_ID = `dept-2c-b-${randomUUID()}`;

  let userAdminA: any;
  let userAdminA2: any;
  let userAdminB: any;
  let userManagerDeptA: any;
  let userManagerDeptB: any;
  let userAgentA1: any;
  let userAgentA2: any;

  let tokenAdminA: string;
  let tokenAdminA2: string;
  let tokenAdminB: string;
  let tokenManagerDeptA: string;
  let tokenAgentA1: string;
  let tokenAgentA2: string;

  let agentA: any;
  let agentB: any;

  let sessionA1: any;
  let sessionA2: any;
  let sessionADeptB: any;
  let sessionB1: any;
  let sessionRace: any;

  let wsBaseUrl: string;

  try {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as any).port;
    wsBaseUrl = `ws://127.0.0.1:${port}/api/inbox/ws`;

    // 1. Create Tenants
    await prisma.tenant.create({
      data: {
        id: TENANT_A_ID,
        name: 'Batch 2C Tenant Alpha',
        slug: `b2c-alpha-${randomUUID().slice(0, 8)}`,
        status: 'active',
        updatedAt: new Date()
      }
    });

    await prisma.tenant.create({
      data: {
        id: TENANT_B_ID,
        name: 'Batch 2C Tenant Beta',
        slug: `b2c-beta-${randomUUID().slice(0, 8)}`,
        status: 'active',
        updatedAt: new Date()
      }
    });

    // 2. Create Departments in Tenant A
    await prisma.department.create({
      data: {
        id: DEPT_A_ID,
        name: 'Support Dept A',
        status: 'ACTIVE',
        tenantId: TENANT_A_ID,
        updatedAt: new Date()
      }
    });

    await prisma.department.create({
      data: {
        id: DEPT_B_ID,
        name: 'Sales Dept B',
        status: 'ACTIVE',
        tenantId: TENANT_A_ID,
        updatedAt: new Date()
      }
    });

    // 3. Ensure Roles & Permissions exist
    const permConvView = await prisma.permission.findFirst({ where: { resource: 'conversations', action: 'view' } });
    const permConvManage = await prisma.permission.findFirst({ where: { resource: 'conversations', action: 'manage' } });

    let roleL2 = await prisma.role.findFirst({ where: { level: 'L2_COMPANY' } });
    if (!roleL2) {
      roleL2 = await prisma.role.create({
        data: { name: 'company_admin_2c', description: 'Company Admin', level: 'L2_COMPANY', isSystem: true }
      });
    }
    let roleL3 = await prisma.role.findFirst({ where: { level: 'L3_DEPARTMENT' } });
    if (!roleL3) {
      roleL3 = await prisma.role.create({
        data: { name: 'dept_manager_2c', description: 'Dept Manager', level: 'L3_DEPARTMENT', isSystem: true }
      });
    }
    let roleL4 = await prisma.role.findFirst({ where: { level: 'L4_AGENT' } });
    if (!roleL4) {
      roleL4 = await prisma.role.create({
        data: { name: 'agent_2c', description: 'Agent', level: 'L4_AGENT', isSystem: true }
      });
    }

    if (permConvView && roleL2) {
      await prisma.rolePermission.upsert({
        where: { roleId_permissionId: { roleId: roleL2.id, permissionId: permConvView.id } },
        update: {},
        create: { roleId: roleL2.id, permissionId: permConvView.id }
      }).catch(() => {});
    }
    if (permConvManage && roleL2) {
      await prisma.rolePermission.upsert({
        where: { roleId_permissionId: { roleId: roleL2.id, permissionId: permConvManage.id } },
        update: {},
        create: { roleId: roleL2.id, permissionId: permConvManage.id }
      }).catch(() => {});
    }
    if (permConvView && roleL3) {
      await prisma.rolePermission.upsert({
        where: { roleId_permissionId: { roleId: roleL3.id, permissionId: permConvView.id } },
        update: {},
        create: { roleId: roleL3.id, permissionId: permConvView.id }
      }).catch(() => {});
    }
    if (permConvView && roleL4) {
      await prisma.rolePermission.upsert({
        where: { roleId_permissionId: { roleId: roleL4.id, permissionId: permConvView.id } },
        update: {},
        create: { roleId: roleL4.id, permissionId: permConvView.id }
      }).catch(() => {});
    }

    const hashedPw = await bcrypt.hash('SecurePassword123!', 10);

    userAdminA = await prisma.user.create({
      data: {
        name: 'Admin Tenant A',
        email: `admin_2c_a_${randomUUID().slice(0, 8)}@test.com`,
        password: hashedPw,
        role: 'admin',
        status: 'active',
        tenantId: TENANT_A_ID,
        updatedAt: new Date()
      }
    });

    userAdminA2 = await prisma.user.create({
      data: {
        name: 'Admin 2 Tenant A',
        email: `admin2_2c_a_${randomUUID().slice(0, 8)}@test.com`,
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
        email: `admin_2c_b_${randomUUID().slice(0, 8)}@test.com`,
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
        email: `mgr_2c_a_${randomUUID().slice(0, 8)}@test.com`,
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
        email: `mgr_2c_b_${randomUUID().slice(0, 8)}@test.com`,
        password: hashedPw,
        role: 'manager',
        status: 'active',
        tenantId: TENANT_A_ID,
        departmentId: DEPT_B_ID,
        updatedAt: new Date()
      }
    });

    userAgentA1 = await prisma.user.create({
      data: {
        name: 'Agent 1 Dept A',
        email: `agent_2c_a1_${randomUUID().slice(0, 8)}@test.com`,
        password: hashedPw,
        role: 'agent',
        status: 'active',
        tenantId: TENANT_A_ID,
        departmentId: DEPT_A_ID,
        updatedAt: new Date()
      }
    });

    userAgentA2 = await prisma.user.create({
      data: {
        name: 'Agent 2 Dept A',
        email: `agent_2c_a2_${randomUUID().slice(0, 8)}@test.com`,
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
        { userId: userAdminA2.id, roleId: roleL2.id, tenantId: TENANT_A_ID },
        { userId: userAdminB.id, roleId: roleL2.id, tenantId: TENANT_B_ID },
        { userId: userManagerDeptA.id, roleId: roleL3.id, tenantId: TENANT_A_ID },
        { userId: userManagerDeptB.id, roleId: roleL3.id, tenantId: TENANT_A_ID },
        { userId: userAgentA1.id, roleId: roleL4.id, tenantId: TENANT_A_ID },
        { userId: userAgentA2.id, roleId: roleL4.id, tenantId: TENANT_A_ID },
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

    tokenAdminA2 = jwt.sign(
      { userId: userAdminA2.id, email: userAdminA2.email, role: 'admin', roleLevel: 'L2_COMPANY', tenantId: TENANT_A_ID, permissions: ['conversations:view', 'conversations:manage'] },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    await prisma.userSession.create({ data: { id: randomUUID(), userId: userAdminA2.id, token: tokenAdminA2, expiresAt: expiry, isActive: true } });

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

    tokenAgentA1 = jwt.sign(
      { userId: userAgentA1.id, email: userAgentA1.email, role: 'agent', roleLevel: 'L4_AGENT', tenantId: TENANT_A_ID, departmentId: DEPT_A_ID, permissions: ['conversations:view'] },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    await prisma.userSession.create({ data: { id: randomUUID(), userId: userAgentA1.id, token: tokenAgentA1, expiresAt: expiry, isActive: true } });

    tokenAgentA2 = jwt.sign(
      { userId: userAgentA2.id, email: userAgentA2.email, role: 'agent', roleLevel: 'L4_AGENT', tenantId: TENANT_A_ID, departmentId: DEPT_A_ID, permissions: ['conversations:view'] },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    await prisma.userSession.create({ data: { id: randomUUID(), userId: userAgentA2.id, token: tokenAgentA2, expiresAt: expiry, isActive: true } });

    // 5. Create AI Agents
    agentA = await prisma.agent.create({
      data: {
        id: `agent-2c-a-${randomUUID()}`,
        name: 'AI Agent Alpha',
        tenantId: TENANT_A_ID,
        updatedAt: new Date()
      }
    });

    agentB = await prisma.agent.create({
      data: {
        id: `agent-2c-b-${randomUUID()}`,
        name: 'AI Agent Beta',
        tenantId: TENANT_B_ID,
        updatedAt: new Date()
      }
    });

    // 6. Create Visitor Sessions & Messages
    const visA1 = await prisma.visitor.create({
      data: { secureId: `vis-2c-a1-${randomUUID()}`, tenantId: TENANT_A_ID, lastActivity: new Date(), updatedAt: new Date() }
    });
    sessionA1 = await prisma.visitorSession.create({
      data: {
        secureId: `sess-2c-a1-${randomUUID()}`,
        channel: 'chat',
        tenantId: TENANT_A_ID,
        visitorId: visA1.id,
        aiAgentId: agentA.id,
        agentId: userAgentA1.id,
        assignedUserId: userAgentA1.id,
        conversationStatus: 'open',
        updatedAt: new Date()
      }
    });
    const leadA1 = await prisma.lead.create({
      data: { name: 'Customer Priority Alpha', email: 'cust_2c_a1@company.com', tenantId: TENANT_A_ID, visitorSessionId: sessionA1.id, assignedToId: userAgentA1.id, updatedAt: new Date() }
    });
    await prisma.conversation.create({
      data: {
        leadId: leadA1.id,
        tenantId: TENANT_A_ID,
        visitorSessionId: sessionA1.id,
        aiAgentId: agentA.id,
        sender: 'visitor',
        message: 'Looking for immediate enterprise live human support'
      }
    });

    // Session A2 (assigned to Manager Dept A)
    const visA2 = await prisma.visitor.create({
      data: { secureId: `vis-2c-a2-${randomUUID()}`, tenantId: TENANT_A_ID, lastActivity: new Date(), updatedAt: new Date() }
    });
    sessionA2 = await prisma.visitorSession.create({
      data: {
        secureId: `sess-2c-a2-${randomUUID()}`,
        channel: 'chat',
        tenantId: TENANT_A_ID,
        visitorId: visA2.id,
        aiAgentId: agentA.id,
        agentId: userManagerDeptA.id,
        assignedUserId: userManagerDeptA.id,
        conversationStatus: 'open',
        updatedAt: new Date()
      }
    });

    // Session A in Dept B
    const visADeptB = await prisma.visitor.create({
      data: { secureId: `vis-2c-adeptb-${randomUUID()}`, tenantId: TENANT_A_ID, lastActivity: new Date(), updatedAt: new Date() }
    });
    sessionADeptB = await prisma.visitorSession.create({
      data: {
        secureId: `sess-2c-adeptb-${randomUUID()}`,
        channel: 'chat',
        tenantId: TENANT_A_ID,
        visitorId: visADeptB.id,
        aiAgentId: agentA.id,
        agentId: userManagerDeptB.id,
        assignedUserId: userManagerDeptB.id,
        conversationStatus: 'open',
        updatedAt: new Date()
      }
    });

    // Session B1 in Tenant B
    const visB1 = await prisma.visitor.create({
      data: { secureId: `vis-2c-b1-${randomUUID()}`, tenantId: TENANT_B_ID, lastActivity: new Date(), updatedAt: new Date() }
    });
    sessionB1 = await prisma.visitorSession.create({
      data: {
        secureId: `sess-2c-b1-${randomUUID()}`,
        channel: 'chat',
        tenantId: TENANT_B_ID,
        visitorId: visB1.id,
        aiAgentId: agentB.id,
        agentId: userAdminB.id,
        conversationStatus: 'open',
        updatedAt: new Date()
      }
    });
    const leadB1 = await prisma.lead.create({
      data: { name: 'Customer Foreign Beta', email: 'cust_2c_b1@foreign.com', tenantId: TENANT_B_ID, visitorSessionId: sessionB1.id, updatedAt: new Date() }
    });
    await prisma.conversation.create({
      data: {
        leadId: leadB1.id,
        tenantId: TENANT_B_ID,
        visitorSessionId: sessionB1.id,
        aiAgentId: agentB.id,
        sender: 'visitor',
        message: 'Looking for immediate enterprise live human support in Beta'
      }
    });

    // Unclaimed Session for Race Condition Test
    const visRace = await prisma.visitor.create({
      data: { secureId: `vis-2c-race-${randomUUID()}`, tenantId: TENANT_A_ID, lastActivity: new Date(), updatedAt: new Date() }
    });
    sessionRace = await prisma.visitorSession.create({
      data: {
        secureId: `sess-2c-race-${randomUUID()}`,
        channel: 'chat',
        tenantId: TENANT_A_ID,
        visitorId: visRace.id,
        aiAgentId: agentA.id,
        status: 'AI',
        conversationStatus: 'open',
        agentId: null,
        assignedUserId: null,
        updatedAt: new Date()
      }
    });
    const leadRace = await prisma.lead.create({
      data: { name: 'Customer Race Condition', email: 'cust_race@test.com', tenantId: TENANT_A_ID, visitorSessionId: sessionRace.id, updatedAt: new Date() }
    });
    await prisma.conversation.create({
      data: {
        leadId: leadRace.id,
        tenantId: TENANT_A_ID,
        visitorSessionId: sessionRace.id,
        aiAgentId: agentA.id,
        sender: 'visitor',
        message: 'Customer requesting human assistance immediately!'
      }
    });

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 1: Tenant-Specific Live Inbox Queue (GET /api/inbox)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('[Test 1] Tenant-Specific Live Inbox Queue');
    const resInboxA = await app.inject({
      method: 'GET',
      url: '/api/inbox',
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });

    assert(resInboxA.statusCode === 200, 'GET /api/inbox returns 200 OK for Tenant A Admin');
    const bodyInboxA = JSON.parse(resInboxA.body);
    const sessionIdsA = bodyInboxA.data.map((s: any) => s.id);

    assert(sessionIdsA.includes(sessionA1.id), 'Tenant A inbox contains Tenant A Session 1');
    assert(sessionIdsA.includes(sessionA2.id), 'Tenant A inbox contains Tenant A Session 2');
    assert(!sessionIdsA.includes(sessionB1.id), 'Tenant A inbox STRICTLY EXCLUDES Tenant B Session 1 under RLS');

    const resInboxB = await app.inject({
      method: 'GET',
      url: '/api/inbox',
      headers: { authorization: `Bearer ${tokenAdminB}` }
    });
    assert(resInboxB.statusCode === 200, 'GET /api/inbox returns 200 OK for Tenant B Admin');
    const bodyInboxB = JSON.parse(resInboxB.body);
    const sessionIdsB = bodyInboxB.data.map((s: any) => s.id);
    assert(sessionIdsB.includes(sessionB1.id), 'Tenant B inbox contains Tenant B Session 1');
    assert(!sessionIdsB.includes(sessionA1.id), 'Tenant B inbox STRICTLY EXCLUDES Tenant A Session 1');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 2: Cross-Tenant Inbox Search Isolation
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 2] Cross-Tenant Inbox Search Isolation');
    const resSearch = await app.inject({
      method: 'GET',
      url: '/api/inbox?search=immediate',
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });

    assert(resSearch.statusCode === 200, 'Search query returns 200 OK');
    const bodySearch = JSON.parse(resSearch.body);
    const foundIds = bodySearch.data.map((s: any) => s.id);

    assert(foundIds.includes(sessionA1.id), 'Search returns matching Tenant A Session 1');
    assert(!foundIds.includes(sessionB1.id), 'Search STRICTLY EXCLUDES Tenant B Session 1 under PostgreSQL RLS');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 3: Direct Session Details & IDOR Rejection (GET /api/inbox/:sessionId)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 3] Direct Session Details & IDOR Rejection');
    const resDetailA = await app.inject({
      method: 'GET',
      url: `/api/inbox/${sessionA1.id}`,
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });
    assert(resDetailA.statusCode === 200, 'Authorized direct GET /api/inbox/:sessionId returns 200 OK');
    const bodyDetailA = JSON.parse(resDetailA.body);
    assert(bodyDetailA.data.id === sessionA1.id, 'Returns accurate session details');
    assert(bodyDetailA.data.Conversation.length > 0, 'Transcript messages populated');

    const resIdor = await app.inject({
      method: 'GET',
      url: `/api/inbox/${sessionB1.id}`,
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });
    assert(resIdor.statusCode === 404, 'Direct IDOR lookup of Tenant B session returns 404 Not Found');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 4: Session CRM Attribute Updates & Privilege Bounds (PUT /api/inbox/:sessionId)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 4] Session CRM Attribute Updates');
    const resPutA = await app.inject({
      method: 'PUT',
      url: `/api/inbox/${sessionA1.id}`,
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: { humanNotes: 'Customer requested Enterprise discount plan', tags: ['vip', 'urgent'] }
    });
    assert(resPutA.statusCode === 200, 'PUT /api/inbox/:sessionId updates session CRM attributes');
    const bodyPutA = JSON.parse(resPutA.body);
    assert(bodyPutA.data.humanNotes === 'Customer requested Enterprise discount plan', 'humanNotes successfully persisted');
    assert(bodyPutA.data.tags.includes('vip'), 'tags successfully persisted');

    // Cross-tenant update blocked
    const resPutCross = await app.inject({
      method: 'PUT',
      url: `/api/inbox/${sessionB1.id}`,
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: { humanNotes: 'Malicious update attempt' }
    });
    assert(resPutCross.statusCode === 404, 'Cross-tenant update attempt returns 404 Not Found');

    // L4 Agent reassigning to another user blocked with 403
    const resReassignL4 = await app.inject({
      method: 'PUT',
      url: `/api/inbox/${sessionA1.id}`,
      headers: { authorization: `Bearer ${tokenAgentA1}` },
      payload: { assignedUserId: userAgentA2.id }
    });
    assert(resReassignL4.statusCode === 403, 'L4 Agent cannot reassign session to another user (returns 403 Forbidden)');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 5: WebSocket Authentication & Tenant Binding via prismaAuth (/api/inbox/ws)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 5] WebSocket Authentication & Tenant Binding');

    // 5.1 No token -> closed 1008
    const wsNoTokenPromise = new Promise<number>((resolve) => {
      const ws = new WebSocket(wsBaseUrl);
      ws.on('close', (code) => resolve(code));
      ws.on('error', () => {});
      setTimeout(() => resolve(200), 1000);
    });
    const codeNoToken = await wsNoTokenPromise;
    assert(codeNoToken === 1008, 'WebSocket connection without token is closed with code 1008');

    // 5.2 Invalid token -> closed 1008
    const wsInvalidPromise = new Promise<number>((resolve) => {
      const ws = new WebSocket(`${wsBaseUrl}?token=invalid.tampered.jwt`);
      ws.on('close', (code) => resolve(code));
      ws.on('error', () => {});
      setTimeout(() => resolve(200), 1000);
    });
    const codeInvalid = await wsInvalidPromise;
    assert(codeInvalid === 1008, 'WebSocket connection with invalid token is closed with code 1008');

    // 5.3 Cross-tenant spoofing via x-tenant-id -> closed 1008
    const wsSpoofPromise = new Promise<number>((resolve) => {
      const ws = new WebSocket(`${wsBaseUrl}?token=${tokenAdminA}&tenantId=${TENANT_B_ID}`);
      ws.on('close', (code) => resolve(code));
      ws.on('error', () => {});
      setTimeout(() => resolve(200), 1000);
    });
    const codeSpoof = await wsSpoofPromise;
    assert(codeSpoof === 1008, 'WebSocket connection with Token A targeting Tenant B is closed with code 1008');

    // 5.4 Valid token connects and receives connected ack
    const wsValidPromise = new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`${wsBaseUrl}?token=${tokenAdminA}&tenantId=${TENANT_A_ID}`);
      let ackReceived = false;

      ws.on('message', (data) => {
        try {
          const parsed = JSON.parse(data.toString());
          if (parsed.event === 'connected') {
            ackReceived = true;
            ws.close();
            resolve(true);
          }
        } catch (_) {}
      });

      ws.on('close', () => {
        if (!ackReceived) resolve(false);
      });
      ws.on('error', () => resolve(false));
      setTimeout(() => resolve(ackReceived), 1500);
    });
    const validConnected = await wsValidPromise;
    assert(validConnected === true, 'WebSocket connection with valid Token A authenticates and receives connected ack');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 6: First-Accept Concurrency Locking on Human Takeover (11.3-09)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 6] First-Accept Concurrency Locking on Human Takeover');

    // Execute true parallel race between Admin 1 and Admin 2 on sessionRace
    const [takeover1, takeover2] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/inbox/${sessionRace.id}/takeover`,
        headers: { authorization: `Bearer ${tokenAdminA}` }
      }),
      app.inject({
        method: 'POST',
        url: `/api/inbox/${sessionRace.id}/takeover`,
        headers: { authorization: `Bearer ${tokenAdminA2}` }
      })
    ]);

    const statusCodes = [takeover1.statusCode, takeover2.statusCode];
    assert(statusCodes.includes(200), 'Exactly one agent succeeds with 200 OK in parallel race');
    assert(statusCodes.includes(409), 'The competing agent receives 409 Conflict due to database concurrency locking');

    const winnerRes = takeover1.statusCode === 200 ? takeover1 : takeover2;
    const loserRes = takeover1.statusCode === 409 ? takeover1 : takeover2;

    const winnerBody = JSON.parse(winnerRes.body);
    const loserBody = JSON.parse(loserRes.body);

    assert(winnerBody.status === 'success', 'Winner receives success response');
    assert(loserBody.message.includes('already been taken over by another agent'), 'Competing agent receives 409 conflict explanation');

    // Subsequent takeover attempt by losing agent also receives 409
    const loserToken = winnerRes === takeover1 ? tokenAdminA2 : tokenAdminA;
    const thirdAttempt = await app.inject({
      method: 'POST',
      url: `/api/inbox/${sessionRace.id}/takeover`,
      headers: { authorization: `Bearer ${loserToken}` }
    });
    assert(thirdAttempt.statusCode === 409, 'Subsequent takeover attempt by second agent rejected with 409 Conflict');

    // Cross-tenant takeover attempt returns 404
    const crossTakeover = await app.inject({
      method: 'POST',
      url: `/api/inbox/${sessionRace.id}/takeover`,
      headers: { authorization: `Bearer ${tokenAdminB}` }
    });
    assert(crossTakeover.statusCode === 404, 'Cross-tenant takeover attempt returns 404 Not Found');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 7: Human Agent Reply Persistence & RLS Scoping
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 7] Human Agent Reply Persistence');
    const resReply = await app.inject({
      method: 'POST',
      url: `/api/inbox/${sessionA1.id}/reply`,
      headers: { authorization: `Bearer ${tokenAgentA1}` },
      payload: { message: 'Hello! I am your human support specialist. How may I assist you today?' }
    });

    assert(resReply.statusCode === 200, 'Assigned agent POST /api/inbox/:sessionId/reply returns 200 OK');
    const bodyReply = JSON.parse(resReply.body);
    assert(bodyReply.data.sender === 'human_agent', 'Reply saved with sender "human_agent"');

    const checkMsg = await prisma.conversation.findFirst({
      where: { visitorSessionId: sessionA1.id, sender: 'human_agent' }
    });
    assert(checkMsg !== null, 'Human reply verified persisted in PostgreSQL database');

    // Cross-tenant reply attempt returns 404
    const resReplyCross = await app.inject({
      method: 'POST',
      url: `/api/inbox/${sessionB1.id}/reply`,
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: { message: 'Malicious cross-tenant message' }
    });
    assert(resReplyCross.statusCode === 404, 'Cross-tenant reply attempt returns 404 Not Found');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 8: Handback to AI & Ownership Validation (11.1-08)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 8] Handback to AI & Ownership Validation');

    // Session A1 is assigned to userAgentA1
    // Unassigned agent Agent A2 cannot hand back session A1
    const resHandbackUnauthorized = await app.inject({
      method: 'POST',
      url: `/api/inbox/${sessionA1.id}/handback`,
      headers: { authorization: `Bearer ${tokenAgentA2}` }
    });
    assert(resHandbackUnauthorized.statusCode === 403 || resHandbackUnauthorized.statusCode === 404, 'Unassigned agent attempting handback is rejected with 403/404');

    // Assigned agent Agent A1 successfully hands back session A1
    const resHandbackAuthorized = await app.inject({
      method: 'POST',
      url: `/api/inbox/${sessionA1.id}/handback`,
      headers: { authorization: `Bearer ${tokenAgentA1}` }
    });
    assert(resHandbackAuthorized.statusCode === 200, 'Assigned agent successfully hands back session with 200 OK');
    const bodyHandback = JSON.parse(resHandbackAuthorized.body);
    assert(bodyHandback.data.status === 'AI', 'Session status reverted to "AI"');
    assert(bodyHandback.data.conversationStatus === 'open', 'Conversation status reset to "open"');

    // Cross-tenant handback returns 404
    const resHandbackCross = await app.inject({
      method: 'POST',
      url: `/api/inbox/${sessionB1.id}/handback`,
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });
    assert(resHandbackCross.statusCode === 404, 'Cross-tenant handback attempt returns 404 Not Found');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 9: CSAT Submission & Evaluation Scoping (11.1-11)
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 9] CSAT Submission & Evaluation Scoping');
    const resCsatPost = await app.inject({
      method: 'POST',
      url: `/api/inbox/${sessionA1.id}/csat`,
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: {
        rating: 5,
        resolutionQuality: 5,
        answerRelevance: 5,
        feedback: 'Outstanding support resolution by human specialist!'
      }
    });

    assert(resCsatPost.statusCode === 200, 'POST /api/inbox/:sessionId/csat returns 200 OK');
    const bodyCsatPost = JSON.parse(resCsatPost.body);
    assert(bodyCsatPost.data.customerSatisfaction === 5, 'CSAT customerSatisfaction stored as 5');
    assert(bodyCsatPost.data.overallScore === 5, 'CSAT overallScore calculated as 5.0');

    // Fetch CSAT evaluations
    const resCsatGet = await app.inject({
      method: 'GET',
      url: `/api/inbox/${sessionA1.id}/csat`,
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });
    assert(resCsatGet.statusCode === 200, 'GET /api/inbox/:sessionId/csat returns 200 OK');
    const bodyCsatGet = JSON.parse(resCsatGet.body);
    assert(bodyCsatGet.data.length >= 1, 'Returns submitted CSAT evaluation list');

    // Cross-tenant CSAT submission returns 404
    const resCsatCross = await app.inject({
      method: 'POST',
      url: `/api/inbox/${sessionB1.id}/csat`,
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: { rating: 1 }
    });
    assert(resCsatCross.statusCode === 404, 'Cross-tenant CSAT submission returns 404 Not Found');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 10: L3 Department Manager Isolation
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 10] L3 Department Manager Isolation');
    const resDeptList = await app.inject({
      method: 'GET',
      url: '/api/inbox',
      headers: { authorization: `Bearer ${tokenManagerDeptA}` }
    });

    assert(resDeptList.statusCode === 200, 'Manager Dept A GET /api/inbox returns 200 OK');
    const bodyDeptList = JSON.parse(resDeptList.body);
    const deptSessionIds = bodyDeptList.data.map((s: any) => s.id);

    assert(deptSessionIds.includes(sessionA1.id), 'Manager Dept A sees Dept A Session 1');
    assert(!deptSessionIds.includes(sessionADeptB.id), 'Manager Dept A CANNOT see Dept B Session');

    // Direct GET of Dept B session by Manager Dept A
    const resDirectDeptB = await app.inject({
      method: 'GET',
      url: `/api/inbox/${sessionADeptB.id}`,
      headers: { authorization: `Bearer ${tokenManagerDeptA}` }
    });
    assert(resDirectDeptB.statusCode === 404 || resDirectDeptB.statusCode === 403, 'Manager Dept A access to Dept B session rejected with 403/404');

    // ──────────────────────────────────────────────────────────────────────────
    // TEST 11: Static Code Audit: Zero Global Prisma in routes/inbox.ts
    // ──────────────────────────────────────────────────────────────────────────
    console.log('\n[Test 11] Static Code Audit: routes/inbox.ts');
    const filePath = path.resolve(__dirname, '../../src/routes/inbox.ts');
    const code = fs.readFileSync(filePath, 'utf8');

    assert(!code.includes("import prisma from '../lib/prisma'"), 'Zero global prisma import in inbox.ts');
    assert(!code.includes("import prisma from '../../lib/prisma'"), 'Zero relative global prisma import');
    assert(!code.includes('prisma.visitorSession'), 'Zero calls to global prisma.visitorSession');
    assert(!code.includes('prisma.conversationEvaluation'), 'Zero calls to global prisma.conversationEvaluation');
    assert(!code.includes('prisma.agent'), 'Zero calls to global prisma.agent');
    assert(code.includes('prismaAuth.userSession'), 'WebSocket route authenticates via least-privileged prismaAuth');
    assert(code.includes('request.prisma'), 'Authenticated routes execute via request.prisma (v3c_app)');
    assert(code.includes('db.$scopedTransaction'), 'Takeover executes under atomic db.$scopedTransaction');

  } catch (err: any) {
    console.error('Unhandled test suite error:', err);
    failed++;
  } finally {
    console.log('\n--- CLEANING UP TEST FIXTURES ---');
    await prisma.conversationEvaluation.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
    await prisma.conversation.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
    await prisma.lead.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
    await prisma.visitorSession.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
    await prisma.visitor.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
    await prisma.agent.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
    await prisma.department.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
    await prisma.userSession.deleteMany({ where: { User: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } } }).catch(() => {});
    await prisma.userRole.deleteMany({ where: { User: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } } }).catch(() => {});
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
