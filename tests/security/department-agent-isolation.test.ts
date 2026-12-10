/**
 * department-agent-isolation.test.ts
 *
 * Automated Security & Isolation Test Suite for V3C P0 — Task 02B:
 * 1. L3 Department Isolation (cross-department denial within the same tenant)
 * 2. L4 Human Agent Isolation (cross-agent conversation access denial, assigned-only access)
 * 3. Direct Record ID Access Scope Validation
 * 4. Background Worker Cross-Tenant Resource Validation
 */

import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import prisma from '../../src/lib/prisma';
import { validateJobTenantContext } from '../../src/workers/index';
import { RealtimeHub } from '../../src/services/realtime/RealtimeHub';
import { Job } from 'bullmq';
import WebSocket from 'ws';

const JWT_SECRET = process.env.JWT_SECRET || 'v3c-super-secret-jwt-key-2026';

const BASE_URL = 'http://127.0.0.1:3000';

let testServer: any = null;

// Fixture identifiers
const TENANT_1_ID = 'dept-test-tenant-1';
const TENANT_2_ID = 'dept-test-tenant-2';

const DEPT_A_ID = 'dept-test-sales';
const DEPT_B_ID = 'dept-test-support';

let userManagerA: any;
let userManagerB: any;
let userAgentA: any;
let userAgentB: any;

let tokenManagerA: string;
let tokenManagerB: string;
let tokenAgentA: string;
let tokenAgentB: string;

let sessionA: any;
let sessionB: any;
let sessionTenant2: any;

let leadA: any;
let leadB: any;

let convA: any;
let convB: any;

async function setup() {
  console.log('\n--- SETTING UP DEPARTMENT & AGENT ISOLATION FIXTURES ---');

  // 1. Clean previous fixtures
  await prisma.conversation.deleteMany({
    where: { tenantId: { in: [TENANT_1_ID, TENANT_2_ID] } }
  }).catch(() => {});

  await prisma.lead.deleteMany({
    where: { tenantId: { in: [TENANT_1_ID, TENANT_2_ID] } }
  }).catch(() => {});

  await prisma.visitorSession.deleteMany({
    where: { tenantId: { in: [TENANT_1_ID, TENANT_2_ID] } }
  }).catch(() => {});

  await prisma.userSession.deleteMany({
    where: { User: { email: { in: ['mgr_a@iso.test', 'mgr_b@iso.test', 'agent_a@iso.test', 'agent_b@iso.test'] } } }
  }).catch(() => {});

  await prisma.userRole.deleteMany({
    where: { User: { email: { in: ['mgr_a@iso.test', 'mgr_b@iso.test', 'agent_a@iso.test', 'agent_b@iso.test'] } } }
  }).catch(() => {});

  await prisma.user.deleteMany({
    where: { email: { in: ['mgr_a@iso.test', 'mgr_b@iso.test', 'agent_a@iso.test', 'agent_b@iso.test'] } }
  }).catch(() => {});

  await prisma.department.deleteMany({
    where: { id: { in: [DEPT_A_ID, DEPT_B_ID] } }
  }).catch(() => {});

  await prisma.agent.deleteMany({
    where: { tenantId: { in: [TENANT_1_ID, TENANT_2_ID] } }
  }).catch(() => {});

  await prisma.tenant.deleteMany({
    where: { id: { in: [TENANT_1_ID, TENANT_2_ID] } }
  }).catch(() => {});

  // 2. Create Tenants
  await prisma.tenant.create({
    data: {
      id: TENANT_1_ID,
      name: 'Isolation Test Tenant 1',
      slug: 'iso-tenant-1',
      status: 'active',
      updatedAt: new Date()
    }
  });

  await prisma.tenant.create({
    data: {
      id: TENANT_2_ID,
      name: 'Isolation Test Tenant 2',
      slug: 'iso-tenant-2',
      status: 'active',
      updatedAt: new Date()
    }
  });

  // 3. Create Departments in Tenant 1
  await prisma.department.create({
    data: {
      id: DEPT_A_ID,
      name: 'Sales Dept A',
      status: 'ACTIVE',
      tenantId: TENANT_1_ID,
      updatedAt: new Date()
    }
  });

  await prisma.department.create({
    data: {
      id: DEPT_B_ID,
      name: 'Support Dept B',
      status: 'ACTIVE',
      tenantId: TENANT_1_ID,
      updatedAt: new Date()
    }
  });

  // 4. Ensure Roles exist
  let roleDeptManager = await prisma.role.findFirst({ where: { level: 'L3_DEPARTMENT' } });
  if (!roleDeptManager) {
    roleDeptManager = await prisma.role.create({
      data: {
        name: 'dept_manager_test',
        description: 'Department Manager Test Role',
        level: 'L3_DEPARTMENT',
        isSystem: true
      }
    });
  }

  let roleAgent = await prisma.role.findFirst({ where: { level: 'L4_AGENT' } });
  if (!roleAgent) {
    roleAgent = await prisma.role.create({
      data: {
        name: 'agent_test',
        description: 'Human Agent Test Role',
        level: 'L4_AGENT',
        isSystem: true
      }
    });
  }

  // 5. Create Users
  userManagerA = await prisma.user.create({
    data: {
      name: 'Manager A (Dept A)',
      email: 'mgr_a@iso.test',
      password: 'password_hash_placeholder',
      role: 'manager',
      status: 'active',
      tenantId: TENANT_1_ID,
      departmentId: DEPT_A_ID,
      updatedAt: new Date()
    }
  });
  await prisma.userRole.create({ data: { userId: userManagerA.id, roleId: roleDeptManager.id } });

  userManagerB = await prisma.user.create({
    data: {
      name: 'Manager B (Dept B)',
      email: 'mgr_b@iso.test',
      password: 'password_hash_placeholder',
      role: 'manager',
      status: 'active',
      tenantId: TENANT_1_ID,
      departmentId: DEPT_B_ID,
      updatedAt: new Date()
    }
  });
  await prisma.userRole.create({ data: { userId: userManagerB.id, roleId: roleDeptManager.id } });

  userAgentA = await prisma.user.create({
    data: {
      name: 'Agent A (Dept A)',
      email: 'agent_a@iso.test',
      password: 'password_hash_placeholder',
      role: 'agent',
      status: 'active',
      tenantId: TENANT_1_ID,
      departmentId: DEPT_A_ID,
      updatedAt: new Date()
    }
  });
  await prisma.userRole.create({ data: { userId: userAgentA.id, roleId: roleAgent.id } });

  userAgentB = await prisma.user.create({
    data: {
      name: 'Agent B (Dept B)',
      email: 'agent_b@iso.test',
      password: 'password_hash_placeholder',
      role: 'agent',
      status: 'active',
      tenantId: TENANT_1_ID,
      departmentId: DEPT_B_ID,
      updatedAt: new Date()
    }
  });
  await prisma.userRole.create({ data: { userId: userAgentB.id, roleId: roleAgent.id } });

  // 6. Generate active sessions & tokens
  const expiry = new Date(Date.now() + 3600 * 1000);

  tokenManagerA = jwt.sign(
    { userId: userManagerA.id, email: userManagerA.email, role: 'manager', roleLevel: 'L3_DEPARTMENT', tenantId: TENANT_1_ID, departmentId: DEPT_A_ID, permissions: ['conversations:view', 'conversations:manage', 'departments:manage'] },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
  await prisma.userSession.create({ data: { id: randomUUID(), userId: userManagerA.id, token: tokenManagerA, expiresAt: expiry, isActive: true } });

  tokenManagerB = jwt.sign(
    { userId: userManagerB.id, email: userManagerB.email, role: 'manager', roleLevel: 'L3_DEPARTMENT', tenantId: TENANT_1_ID, departmentId: DEPT_B_ID, permissions: ['conversations:view', 'conversations:manage', 'departments:manage'] },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
  await prisma.userSession.create({ data: { id: randomUUID(), userId: userManagerB.id, token: tokenManagerB, expiresAt: expiry, isActive: true } });

  tokenAgentA = jwt.sign(
    { userId: userAgentA.id, email: userAgentA.email, role: 'agent', roleLevel: 'L4_AGENT', tenantId: TENANT_1_ID, departmentId: DEPT_A_ID, permissions: ['conversations:view'] },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
  await prisma.userSession.create({ data: { id: randomUUID(), userId: userAgentA.id, token: tokenAgentA, expiresAt: expiry, isActive: true } });

  tokenAgentB = jwt.sign(
    { userId: userAgentB.id, email: userAgentB.email, role: 'agent', roleLevel: 'L4_AGENT', tenantId: TENANT_1_ID, departmentId: DEPT_B_ID, permissions: ['conversations:view'] },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
  await prisma.userSession.create({ data: { id: randomUUID(), userId: userAgentB.id, token: tokenAgentB, expiresAt: expiry, isActive: true } });

  // 7. Create AI Agent for Conversation foreign key
  const aiAgent1 = await prisma.agent.create({
    data: {
      id: 'agent-ai-iso-1',
      tenantId: TENANT_1_ID,
      name: 'Support AI',
      voice: 'alloy',
      systemPrompt: 'Test Prompt',
      updatedAt: new Date()
    }
  });

  // 8. Create Visitors, Leads & Sessions
  const visitorA = await prisma.visitor.create({ data: { lastActivity: new Date(), updatedAt: new Date() } });
  const visitorB = await prisma.visitor.create({ data: { lastActivity: new Date(), updatedAt: new Date() } });
  const visitorT2 = await prisma.visitor.create({ data: { lastActivity: new Date(), updatedAt: new Date() } });

  leadA = await prisma.lead.create({
    data: {
      name: 'Lead Customer A',
      email: 'lead_a@customer.com',
      tenantId: TENANT_1_ID,
      assignedToId: userAgentA.id,
      visitorId: visitorA.id,
      updatedAt: new Date()
    }
  });

  leadB = await prisma.lead.create({
    data: {
      name: 'Lead Customer B',
      email: 'lead_b@customer.com',
      tenantId: TENANT_1_ID,
      assignedToId: userAgentB.id,
      visitorId: visitorB.id,
      updatedAt: new Date()
    }
  });

  sessionA = await prisma.visitorSession.create({
    data: {
      visitorId: visitorA.id,
      tenantId: TENANT_1_ID,
      agentId: userAgentA.id,
      assignedUserId: userAgentA.id,
      aiAgentId: aiAgent1.id,
      conversationStatus: 'open',
      status: 'HUMAN',
      updatedAt: new Date()
    }
  });

  sessionB = await prisma.visitorSession.create({
    data: {
      visitorId: visitorB.id,
      tenantId: TENANT_1_ID,
      agentId: userAgentB.id,
      assignedUserId: userAgentB.id,
      aiAgentId: aiAgent1.id,
      conversationStatus: 'open',
      status: 'HUMAN',
      updatedAt: new Date()
    }
  });

  sessionTenant2 = await prisma.visitorSession.create({
    data: {
      visitorId: visitorT2.id,
      tenantId: TENANT_2_ID,
      conversationStatus: 'open',
      status: 'AI',
      updatedAt: new Date()
    }
  });

  convA = await prisma.conversation.create({
    data: {
      leadId: leadA.id,
      message: 'Hello Agent A in Dept A',
      sender: 'visitor',
      tenantId: TENANT_1_ID,
      visitorSessionId: sessionA.id,
      aiAgentId: aiAgent1.id
    }
  });

  convB = await prisma.conversation.create({
    data: {
      leadId: leadB.id,
      message: 'Hello Agent B in Dept B',
      sender: 'visitor',
      tenantId: TENANT_1_ID,
      visitorSessionId: sessionB.id,
      aiAgentId: aiAgent1.id
    }
  });

  console.log('[SETUP] Isolation test fixtures initialized successfully.');
}

async function teardown() {
  console.log('\n--- CLEANING UP ISOLATION FIXTURES ---');
  try {
    await prisma.conversation.deleteMany({ where: { tenantId: { in: [TENANT_1_ID, TENANT_2_ID] } } });
    await prisma.lead.deleteMany({ where: { tenantId: { in: [TENANT_1_ID, TENANT_2_ID] } } });
    await prisma.visitorSession.deleteMany({ where: { tenantId: { in: [TENANT_1_ID, TENANT_2_ID] } } });
    await prisma.userSession.deleteMany({ where: { User: { email: { in: ['mgr_a@iso.test', 'mgr_b@iso.test', 'agent_a@iso.test', 'agent_b@iso.test'] } } } });
    await prisma.userRole.deleteMany({ where: { User: { email: { in: ['mgr_a@iso.test', 'mgr_b@iso.test', 'agent_a@iso.test', 'agent_b@iso.test'] } } } });
    await prisma.user.deleteMany({ where: { email: { in: ['mgr_a@iso.test', 'mgr_b@iso.test', 'agent_a@iso.test', 'agent_b@iso.test'] } } });
    await prisma.department.deleteMany({ where: { id: { in: [DEPT_A_ID, DEPT_B_ID] } } });
    await prisma.agent.deleteMany({ where: { tenantId: { in: [TENANT_1_ID, TENANT_2_ID] } } });
    await prisma.tenant.deleteMany({ where: { id: { in: [TENANT_1_ID, TENANT_2_ID] } } });
    console.log('[TEARDOWN] Isolation fixtures cleaned up.');
  } catch (err: any) {
    console.warn('[TEARDOWN] Warning during cleanup:', err.message);
  }
}

let passedTests = 0;
let totalTests = 0;

function assert(condition: boolean, testName: string, detail?: string) {
  totalTests++;
  if (condition) {
    console.log(`  [PASS] ${testName}`);
    passedTests++;
  } else {
    console.error(`  [FAIL] ${testName}${detail ? ` - ${detail}` : ''}`);
  }
}

async function runTests() {
  const { default: app } = await import('../../src/app');
  testServer = app;
  await testServer.ready();

  // =========================================================================
  // 1. TEST: L3 Department Isolation
  // =========================================================================
  console.log('\n========================================');
  console.log('1. TEST: L3 Department Isolation');
  console.log('========================================');

  // 1.1 Manager A listing conversations only sees Department A
  const resListMgrA = await testServer.inject({
    method: 'GET',
    url: '/api/conversations',
    headers: { authorization: `Bearer ${tokenManagerA}` }
  });
  const listMgrA = JSON.parse(resListMgrA.body);
  const convIdsMgrA = (listMgrA.data || []).map((c: any) => c.id);
  assert(
    resListMgrA.statusCode === 200 && convIdsMgrA.includes(sessionA.id) && !convIdsMgrA.includes(sessionB.id),
    'L3 Manager A listing conversations only sees Department A records',
    `got status ${resListMgrA.statusCode}, sessionIds: ${JSON.stringify(convIdsMgrA)}`
  );

  // 1.2 Manager A direct access to Session B (Dept B) returns 404
  const resGetSessionBByMgrA = await testServer.inject({
    method: 'GET',
    url: `/api/conversations/${sessionB.id}`,
    headers: { authorization: `Bearer ${tokenManagerA}` }
  });
  assert(
    resGetSessionBByMgrA.statusCode === 404,
    'L3 Manager A direct access to Department B conversation returns 404 Not Found',
    `got status ${resGetSessionBByMgrA.statusCode}`
  );

  // 1.3 Manager A direct access to Session A (Dept A) returns 200
  const resGetSessionAByMgrA = await testServer.inject({
    method: 'GET',
    url: `/api/conversations/${sessionA.id}`,
    headers: { authorization: `Bearer ${tokenManagerA}` }
  });
  assert(
    resGetSessionAByMgrA.statusCode === 200,
    'L3 Manager A direct access to Department A conversation returns 200 OK',
    `got status ${resGetSessionAByMgrA.statusCode}`
  );

  // 1.4 Manager A attempting to access Session B via inbox returns 404
  const resInboxSessionBByMgrA = await testServer.inject({
    method: 'GET',
    url: `/api/inbox/${sessionB.id}`,
    headers: { authorization: `Bearer ${tokenManagerA}` }
  });
  assert(
    resInboxSessionBByMgrA.statusCode === 404,
    'L3 Manager A accessing Department B via /api/inbox/:sessionId returns 404',
    `got status ${resInboxSessionBByMgrA.statusCode}`
  );

  // 1.5 Manager A updating Department B via PUT /api/departments/:id is blocked (403)
  const resUpdateDeptBByMgrA = await testServer.inject({
    method: 'PUT',
    url: `/api/departments/${DEPT_B_ID}`,
    headers: { authorization: `Bearer ${tokenManagerA}` },
    payload: { name: 'Compromised Support Dept' }
  });
  assert(
    resUpdateDeptBByMgrA.statusCode === 403,
    'L3 Manager A cannot modify Department B via /api/departments/:id (returns 403 Forbidden)',
    `got status ${resUpdateDeptBByMgrA.statusCode}`
  );

  // 1.6 Manager A updating their own Department A succeeds (200)
  const resUpdateDeptAByMgrA = await testServer.inject({
    method: 'PUT',
    url: `/api/departments/${DEPT_A_ID}`,
    headers: { authorization: `Bearer ${tokenManagerA}` },
    payload: { name: 'Sales Dept A (Updated)' }
  });
  assert(
    resUpdateDeptAByMgrA.statusCode === 200,
    'L3 Manager A can update their own Department A via /api/departments/:id (returns 200 OK)',
    `got status ${resUpdateDeptAByMgrA.statusCode}`
  );

  // =========================================================================
  // 2. TEST: L4 Human Agent Isolation
  // =========================================================================
  console.log('\n========================================');
  console.log('2. TEST: L4 Human Agent Isolation');
  console.log('========================================');

  // 2.1 Agent A listing conversations only sees assigned Session A
  const resListAgentA = await testServer.inject({
    method: 'GET',
    url: '/api/conversations',
    headers: { authorization: `Bearer ${tokenAgentA}` }
  });
  const listAgentA = JSON.parse(resListAgentA.body);
  const convIdsAgentA = (listAgentA.data || []).map((c: any) => c.id);
  assert(
    resListAgentA.statusCode === 200 && convIdsAgentA.includes(sessionA.id) && !convIdsAgentA.includes(sessionB.id),
    'L4 Agent A listing conversations only sees assigned conversation',
    `got status ${resListAgentA.statusCode}, sessionIds: ${JSON.stringify(convIdsAgentA)}`
  );

  // 2.2 Agent A direct access to Agent B conversation returns 404
  const resGetConvBByAgentA = await testServer.inject({
    method: 'GET',
    url: `/api/conversations/${sessionB.id}`,
    headers: { authorization: `Bearer ${tokenAgentA}` }
  });
  assert(
    resGetConvBByAgentA.statusCode === 404,
    'L4 Agent A direct access to Agent B conversation returns 404 Not Found',
    `got status ${resGetConvBByAgentA.statusCode}`
  );

  // 2.3 Agent A direct access to assigned Session A returns 200
  const resGetConvAByAgentA = await testServer.inject({
    method: 'GET',
    url: `/api/conversations/${sessionA.id}`,
    headers: { authorization: `Bearer ${tokenAgentA}` }
  });
  assert(
    resGetConvAByAgentA.statusCode === 200,
    'L4 Agent A direct access to assigned conversation returns 200 OK',
    `got status ${resGetConvAByAgentA.statusCode}`
  );

  // 2.4 Agent A attempting to reply to Agent B session is blocked (403 or 404 under RLS)
  const resReplyAgentB = await testServer.inject({
    method: 'POST',
    url: `/api/inbox/${sessionB.id}/reply`,
    headers: { authorization: `Bearer ${tokenAgentA}` },
    payload: { message: 'Unauthorized reply attempt from Agent A' }
  });
  assert(
    resReplyAgentB.statusCode === 403 || resReplyAgentB.statusCode === 404,
    'L4 Agent A replying to Agent B conversation returns 403 Forbidden or 404 Not Found',
    `got status ${resReplyAgentB.statusCode}`
  );

  // 2.5 Agent A replying to assigned Session A succeeds (200)
  const resReplyAgentA = await testServer.inject({
    method: 'POST',
    url: `/api/inbox/${sessionA.id}/reply`,
    headers: { authorization: `Bearer ${tokenAgentA}` },
    payload: { message: 'Authorized agent reply from Agent A' }
  });
  assert(
    resReplyAgentA.statusCode === 200,
    'L4 Agent A replying to assigned conversation returns 200 OK',
    `got status ${resReplyAgentA.statusCode}`
  );

  // 2.6 Agent A deleting conversations is prohibited (403)
  const resDeleteConvByAgentA = await testServer.inject({
    method: 'DELETE',
    url: `/api/conversations/${sessionA.id}`,
    headers: { authorization: `Bearer ${tokenAgentA}` }
  });
  assert(
    resDeleteConvByAgentA.statusCode === 403,
    'L4 Agent cannot delete conversations (returns 403 Forbidden)',
    `got status ${resDeleteConvByAgentA.statusCode}`
  );

  // 2.7 Agent A attempting to reassign session to another user is blocked (403)
  const resReassignByAgentA = await testServer.inject({
    method: 'PUT',
    url: `/api/inbox/${sessionA.id}`,
    headers: { authorization: `Bearer ${tokenAgentA}` },
    payload: { assignedUserId: userAgentB.id }
  });
  assert(
    resReassignByAgentA.statusCode === 403,
    'L4 Agent cannot reassign session to another user (returns 403 Forbidden)',
    `got status ${resReassignByAgentA.statusCode}`
  );

  // =========================================================================
  // 3. TEST: Real-Time WebSocket Scoped Broadcasts
  // =========================================================================
  console.log('\n========================================');
  console.log('3. TEST: Real-Time WebSocket Scoped Broadcasts');
  console.log('========================================');

  let agentAReceived = false;
  let managerAReceived = false;

  const mockSocketAgentA: any = {
    readyState: WebSocket.OPEN,
    send: (data: string) => {
      const msg = JSON.parse(data);
      if (msg.event === 'session_takeover') {
        agentAReceived = true;
      }
    },
    on: () => {}
  };

  const mockSocketManagerA: any = {
    readyState: WebSocket.OPEN,
    send: (data: string) => {
      const msg = JSON.parse(data);
      if (msg.event === 'session_takeover') {
        managerAReceived = true;
      }
    },
    on: () => {}
  };

  RealtimeHub.registerClient(TENANT_1_ID, mockSocketAgentA, {
    userId: userAgentA.id,
    roleLevel: 'L4_AGENT',
    departmentId: DEPT_A_ID
  });

  RealtimeHub.registerClient(TENANT_1_ID, mockSocketManagerA, {
    userId: userManagerA.id,
    roleLevel: 'L3_DEPARTMENT',
    departmentId: DEPT_A_ID
  });

  // Broadcast an event that belongs to Agent B in Department B
  RealtimeHub.broadcast(TENANT_1_ID, 'session_takeover', {
    sessionId: sessionB.id,
    assignedUserId: userAgentB.id,
    agentId: userAgentB.id,
    departmentId: DEPT_B_ID
  });

  assert(
    agentAReceived === false,
    'RealtimeHub filters out events belonging to other agents for L4 subscribers'
  );
  assert(
    managerAReceived === false,
    'RealtimeHub filters out events belonging to other departments for L3 subscribers'
  );

  // =========================================================================
  // 4. TEST: Background Worker Cross-Tenant Resource Validation
  // =========================================================================
  console.log('\n========================================');
  console.log('4. TEST: Background Worker Cross-Tenant Resource Validation');
  console.log('========================================');

  // 4.1 Worker job with Tenant 1 referencing Session in Tenant 2 is rejected
  let crossTenantRejected = false;
  try {
    const maliciousJob = {
      id: 'job-cross-tenant-1',
      name: 'process-session',
      queueName: 'conversation',
      data: {
        tenantId: TENANT_1_ID,
        sessionId: sessionTenant2.id // Belongs to TENANT_2_ID!
      }
    } as unknown as Job;

    await validateJobTenantContext(maliciousJob);
  } catch (err: any) {
    if (err.message.includes('Cross-tenant resource mismatch')) {
      crossTenantRejected = true;
    }
  }
  assert(
    crossTenantRejected === true,
    'Worker job referencing cross-tenant session is rejected by validateJobTenantContext'
  );

  // 4.2 Worker job with Tenant 1 referencing valid Session in Tenant 1 passes
  let validJobPassed = false;
  try {
    const validJob = {
      id: 'job-valid-1',
      name: 'process-session',
      queueName: 'conversation',
      data: {
        tenantId: TENANT_1_ID,
        sessionId: sessionA.id
      }
    } as unknown as Job;

    validJobPassed = await validateJobTenantContext(validJob);
  } catch (err: any) {
    validJobPassed = false;
  }
  assert(
    validJobPassed === true,
    'Worker job referencing matching tenant session passes validateJobTenantContext'
  );

  // 4.3 Worker job with Tenant 2 referencing Lead in Tenant 1 is rejected
  let crossLeadRejected = false;
  try {
    const maliciousLeadJob = {
      id: 'job-cross-lead-1',
      name: 'sync-lead',
      queueName: 'lead',
      data: {
        tenantId: TENANT_2_ID,
        leadId: leadA.id // Belongs to TENANT_1_ID!
      }
    } as unknown as Job;

    await validateJobTenantContext(maliciousLeadJob);
  } catch (err: any) {
    if (err.message.includes('Cross-tenant resource mismatch')) {
      crossLeadRejected = true;
    }
  }
  assert(
    crossLeadRejected === true,
    'Worker job referencing cross-tenant lead is rejected by validateJobTenantContext'
  );

  console.log('\n========================================');
  console.log(`TOTAL TESTS: ${totalTests} | PASSED: ${passedTests} | FAILED: ${totalTests - passedTests}`);
  console.log('========================================\n');

  if (passedTests !== totalTests) {
    throw new Error(`${totalTests - passedTests} Department & Agent Isolation tests failed!`);
  }
}

async function main() {
  try {
    await setup();
    await runTests();
  } catch (err: any) {
    console.error('[ISOLATION TEST ERROR]', err);
    process.exitCode = 1;
  } finally {
    await teardown();
    if (testServer) {
      await testServer.close();
    }
    await prisma.$disconnect();
    process.exit(process.exitCode || 0);
  }
}

main();
