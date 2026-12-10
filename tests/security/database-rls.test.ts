import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

import { randomUUID } from 'crypto';
import prisma from '../../src/lib/prisma';
import { createScopedPrismaClient, generateRlsContextSql } from '../../src/lib/prismaScoped';

let tenantA: any;
let tenantB: any;
let deptA: any;
let deptB: any;
let userA: any;
let userB: any;
let agentRecordA: any;
let agentRecordB: any;
let sessionA: any;
let sessionB: any;

let passedTests = 0;
let failedTests = 0;

function assert(condition: boolean, testName: string, details?: string) {
  if (condition) {
    passedTests++;
    console.log(`  [PASS] ${testName}`);
  } else {
    failedTests++;
    console.error(`  [FAIL] ${testName}${details ? ` -> ${details}` : ''}`);
  }
}

async function setup() {
  console.log('\n--- SETTING UP RLS DATABASE TEST FIXTURES ---');

  // Clean previous fixtures if any
  await prisma.conversation.deleteMany({ where: { message: { in: ['RLS_MSG_A', 'RLS_MSG_B'] } } });
  await prisma.visitorSession.deleteMany({ where: { sessionId: { in: ['RLS_SESS_A', 'RLS_SESS_B'] } } });
  await prisma.agent.deleteMany({ where: { name: { in: ['RLS_AGENT_A', 'RLS_AGENT_B'] } } });
  await prisma.userSession.deleteMany({ where: { User: { email: { in: ['rls_user_a@test.com', 'rls_user_b@test.com'] } } } });
  await prisma.userRole.deleteMany({ where: { User: { email: { in: ['rls_user_a@test.com', 'rls_user_b@test.com'] } } } });
  await prisma.user.deleteMany({ where: { email: { in: ['rls_user_a@test.com', 'rls_user_b@test.com'] } } });
  await prisma.department.deleteMany({ where: { name: { in: ['RLS_DEPT_A', 'RLS_DEPT_B'] } } });
  await prisma.tenantLimit.deleteMany({ where: { Tenant: { slug: { in: ['rls-tenant-a', 'rls-tenant-b'] } } } });
  await prisma.tenant.deleteMany({ where: { slug: { in: ['rls-tenant-a', 'rls-tenant-b'] } } });

  // 1. Create Tenant A and Tenant B
  tenantA = await prisma.tenant.create({
    data: {
      id: randomUUID(),
      name: 'RLS Test Tenant A',
      slug: 'rls-tenant-a',
      status: 'active',
      updatedAt: new Date()
    }
  });

  tenantB = await prisma.tenant.create({
    data: {
      id: randomUUID(),
      name: 'RLS Test Tenant B',
      slug: 'rls-tenant-b',
      status: 'active',
      updatedAt: new Date()
    }
  });

  // 2. Create Departments for Tenant A
  deptA = await prisma.department.create({
    data: {
      id: randomUUID(),
      name: 'RLS_DEPT_A',
      tenantId: tenantA.id,
      updatedAt: new Date()
    }
  });

  deptB = await prisma.department.create({
    data: {
      id: randomUUID(),
      name: 'RLS_DEPT_B',
      tenantId: tenantA.id,
      updatedAt: new Date()
    }
  });

  // 3. Create Users
  userA = await prisma.user.create({
    data: {
      name: 'RLS User A (Dept A)',
      email: 'rls_user_a@test.com',
      password: 'hashed_password',
      tenantId: tenantA.id,
      departmentId: deptA.id,
      updatedAt: new Date()
    }
  });

  userB = await prisma.user.create({
    data: {
      name: 'RLS User B (Dept B)',
      email: 'rls_user_b@test.com',
      password: 'hashed_password',
      tenantId: tenantA.id,
      departmentId: deptB.id,
      updatedAt: new Date()
    }
  });

  // 4. Create AI Agents
  agentRecordA = await prisma.agent.create({
    data: {
      id: 'rls-agent-a-' + randomUUID().slice(0, 8),
      name: 'RLS_AGENT_A',
      tenantId: tenantA.id,
      updatedAt: new Date()
    }
  });

  agentRecordB = await prisma.agent.create({
    data: {
      id: 'rls-agent-b-' + randomUUID().slice(0, 8),
      name: 'RLS_AGENT_B',
      tenantId: tenantB.id,
      updatedAt: new Date()
    }
  });

  // 5. Create Visitor
  const visitorA = await prisma.visitor.create({
    data: { tenantId: tenantA.id, updatedAt: new Date(), lastActivity: new Date() }
  });

  // 6. Create Visitor Sessions
  sessionA = await prisma.visitorSession.create({
    data: {
      tenantId: tenantA.id,
      visitorId: visitorA.id,
      sessionId: 'RLS_SESS_A',
      agentId: userA.id,
      assignedUserId: userA.id,
      aiAgentId: agentRecordA.id,
      updatedAt: new Date()
    }
  });

  sessionB = await prisma.visitorSession.create({
    data: {
      tenantId: tenantA.id,
      visitorId: visitorA.id,
      sessionId: 'RLS_SESS_B',
      agentId: userB.id,
      assignedUserId: userB.id,
      aiAgentId: agentRecordA.id,
      updatedAt: new Date()
    }
  });

  console.log('Fixtures created successfully.');
}

async function teardown() {
  console.log('\n--- CLEANING UP RLS TEST FIXTURES ---');
  try {
    await prisma.conversation.deleteMany({ where: { message: { in: ['RLS_MSG_A', 'RLS_MSG_B'] } } });
    await prisma.visitorSession.deleteMany({ where: { sessionId: { in: ['RLS_SESS_A', 'RLS_SESS_B'] } } });
    await prisma.agent.deleteMany({ where: { name: { in: ['RLS_AGENT_A', 'RLS_AGENT_B'] } } });
    await prisma.userSession.deleteMany({ where: { User: { email: { in: ['rls_user_a@test.com', 'rls_user_b@test.com'] } } } });
    await prisma.userRole.deleteMany({ where: { User: { email: { in: ['rls_user_a@test.com', 'rls_user_b@test.com'] } } } });
    await prisma.user.deleteMany({ where: { email: { in: ['rls_user_a@test.com', 'rls_user_b@test.com'] } } });
    await prisma.department.deleteMany({ where: { name: { in: ['RLS_DEPT_A', 'RLS_DEPT_B'] } } });
    await prisma.visitor.deleteMany({ where: { tenantId: { in: [tenantA?.id, tenantB?.id] } } });
    await prisma.tenantLimit.deleteMany({ where: { Tenant: { slug: { in: ['rls-tenant-a', 'rls-tenant-b'] } } } });
    await prisma.tenant.deleteMany({ where: { slug: { in: ['rls-tenant-a', 'rls-tenant-b'] } } });
  } catch (e: any) {
    console.error('Teardown warning:', e.message);
  }
}

async function runTests() {
  console.log('\n=== RUNNING DATABASE RLS ACCEPTANCE TEST SUITE ===');

  // Helper: execute as v3c_app role inside a transaction
  async function asV3cApp<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    return prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL SESSION AUTHORIZATION v3c_app;`);
      return fn(tx);
    });
  }

  // 1. Unsigned / Missing Context Query (Fail-Closed)
  await asV3cApp(async (tx) => {
    const agents = await tx.$queryRawUnsafe(`SELECT * FROM "Agent";`);
    assert(agents.length === 0, '1. Unsigned query under v3c_app returns 0 rows (Fail-Closed)');
  });

  // 2. Direct set_config without valid HMAC signature
  await asV3cApp(async (tx) => {
    await tx.$executeRawUnsafe(`SELECT set_config('app.current_tenant_id', '${tenantB.id}', true);`);
    const agents = await tx.$queryRawUnsafe(`SELECT * FROM "Agent";`);
    assert(agents.length === 0, '2. Direct set_config without HMAC signature is ignored (0 rows)');
  });

  // 3. Forged HMAC signature attack
  await asV3cApp(async (tx) => {
    await tx.$executeRawUnsafe(`
      SELECT set_config('app.current_tenant_id', '${tenantB.id}', true),
             set_config('app.context_nonce', 'fake-nonce', true),
             set_config('app.context_timestamp', '${Math.floor(Date.now() / 1000)}', true),
             set_config('app.context_signature', 'deadbeef0000111122223333444455556666777788889999aaaabbbbccccdddd', true);
    `);
    const agents = await tx.$queryRawUnsafe(`SELECT * FROM "Agent";`);
    assert(agents.length === 0, '3. Forged HMAC signature rejected by database (0 rows)');
  });

  // 4. Legitimate Tenant A Scoped Client reads ONLY Tenant A
  const scopedClientA = createScopedPrismaClient({
    tenantId: tenantA.id,
    roleLevel: 'L2_COMPANY'
  });

  await asV3cApp(async (tx) => {
    // Generate context SQL and apply
    const ctxSql = generateRlsContextSql({ tenantId: tenantA.id, roleLevel: 'L2_COMPANY' });
    await tx.$executeRaw(ctxSql);
    const agents: any[] = await tx.$queryRawUnsafe(`SELECT * FROM "Agent";`);
    const allTenantA = agents.length > 0 && agents.every((a: any) => a.tenantId === tenantA.id);
    assert(allTenantA, '4. Legitimate signed Tenant A context reads ONLY Tenant A records', `Count: ${agents.length}`);
  });

  // 5. Cross-tenant IDOR read (Tenant A querying Tenant B agent ID)
  await asV3cApp(async (tx) => {
    const ctxSql = generateRlsContextSql({ tenantId: tenantA.id, roleLevel: 'L2_COMPANY' });
    await tx.$executeRaw(ctxSql);
    const agents: any[] = await tx.$queryRawUnsafe(`SELECT * FROM "Agent" WHERE id = '${agentRecordB.id}';`);
    assert(agents.length === 0, '5. Tenant A querying Tenant B record ID returns 0 rows (IDOR blocked)');
  });

  // 6. Cross-tenant INSERT into Tenant B with Tenant A context
  await asV3cApp(async (tx) => {
    const ctxSql = generateRlsContextSql({ tenantId: tenantA.id, roleLevel: 'L2_COMPANY' });
    await tx.$executeRaw(ctxSql);
    let error: any = null;
    try {
      await tx.$executeRawUnsafe(`
        INSERT INTO "Agent" (id, name, "tenantId", "updatedAt") 
        VALUES ('malicious-agent', 'MALICIOUS_AGENT', '${tenantB.id}', NOW());
      `);
    } catch (e: any) {
      error = e;
    }
    const isBlocked = error && (error.message.includes('violates row-level security policy') || error.message.includes('42501'));
    assert(isBlocked, '6. Cross-tenant INSERT rejected with RLS policy check violation');
  });

  // 7. L3 Department Isolation
  await asV3cApp(async (tx) => {
    // L3 Manager for Department A
    const ctxSql = generateRlsContextSql({
      tenantId: tenantA.id,
      roleLevel: 'L3_DEPARTMENT',
      departmentId: deptA.id
    });
    await tx.$executeRaw(ctxSql);

    // Can access Dept A department record
    const deptsA: any[] = await tx.$queryRawUnsafe(`SELECT * FROM "Department" WHERE id = '${deptA.id}';`);
    // Cannot access Dept B department record
    const deptsB: any[] = await tx.$queryRawUnsafe(`SELECT * FROM "Department" WHERE id = '${deptB.id}';`);
    // Can access Dept A session
    const sessionsA: any[] = await tx.$queryRawUnsafe(`SELECT * FROM "VisitorSession" WHERE id = ${sessionA.id};`);
    // Cannot access Dept B session
    const sessionsB: any[] = await tx.$queryRawUnsafe(`SELECT * FROM "VisitorSession" WHERE id = ${sessionB.id};`);

    const l3Success = deptsA.length === 1 && deptsB.length === 0 && sessionsA.length === 1 && sessionsB.length === 0;
    assert(l3Success, '7. L3 Department Manager isolated strictly to assigned department');
  });

  // 8. L4 Human Agent Isolation
  await asV3cApp(async (tx) => {
    // L4 Agent User A
    const ctxSql = generateRlsContextSql({
      tenantId: tenantA.id,
      roleLevel: 'L4_AGENT',
      userId: userA.id
    });
    await tx.$executeRaw(ctxSql);

    // Can access assigned Session A
    const mySessions: any[] = await tx.$queryRawUnsafe(`SELECT * FROM "VisitorSession" WHERE id = ${sessionA.id};`);
    // Cannot access unassigned Session B
    const otherSessions: any[] = await tx.$queryRawUnsafe(`SELECT * FROM "VisitorSession" WHERE id = ${sessionB.id};`);

    const l4Success = mySessions.length === 1 && otherSessions.length === 0;
    assert(l4Success, '8. L4 Human Agent isolated strictly to assigned sessions');
  });

  // 9. Privilege escalation via SET ROLE
  await asV3cApp(async (tx) => {
    let error: any = null;
    try {
      await tx.$executeRawUnsafe(`SET ROLE v3c_admin;`);
    } catch (e: any) {
      error = e;
    }
    const isDenied = error && (error.message.includes('permission denied to set role') || error.message.includes('42501'));
    assert(isDenied, '9. Privilege escalation via SET ROLE v3c_admin blocked with SQLSTATE 42501');
  });

  // 10. Connection Pool Concurrency Isolation (Zero Bleed across interleaved queries)
  const concurrentRounds = 50;
  let poolBleed = false;

  const tasks = Array.from({ length: concurrentRounds }).map((_, i) => {
    const isEven = i % 2 === 0;
    const targetTenant = isEven ? tenantA : tenantB;
    const targetName = isEven ? 'RLS_AGENT_A' : 'RLS_AGENT_B';

    return asV3cApp(async (tx) => {
      const ctx = generateRlsContextSql({ tenantId: targetTenant.id, roleLevel: 'L2_COMPANY' });
      await tx.$executeRaw(ctx);
      const agents: any[] = await tx.$queryRawUnsafe(`SELECT * FROM "Agent";`);
      const wrongAgents = agents.filter((a: any) => a.tenantId !== targetTenant.id);
      if (wrongAgents.length > 0) {
        poolBleed = true;
      }
    });
  });

  await Promise.all(tasks);
  assert(!poolBleed, '10. Connection pool concurrency: 50 interleaved queries show 0 context bleed');

  console.log(`\nResults: ${passedTests} passed, ${failedTests} failed.`);
  if (failedTests > 0) {
    throw new Error(`${failedTests} tests failed.`);
  }
}

async function main() {
  try {
    await setup();
    await runTests();
  } finally {
    await teardown();
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error('\nTest Suite Fatal Error:', e);
  process.exit(1);
});
