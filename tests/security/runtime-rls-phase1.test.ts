import dotenv from 'dotenv';
import path from 'path';

// Load environment from backend root
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import bcrypt from 'bcrypt';
import app from '../../src/app';
import prisma, { prismaApp, prismaAuth } from '../../src/lib/prisma';
import { createScopedPrismaClient, generateRlsContextSql } from '../../src/lib/prismaScoped';

const JWT_SECRET = process.env.JWT_SECRET || 'v3c-super-secret-jwt-key-2026';

let tenantA: any;
let tenantB: any;
let userA: any;
let userB: any;
let tokenA: string;
let tokenB: string;
let sessionA: any;
let sessionB: any;
let agentA: any;
let agentB: any;

let passed = 0;
let failed = 0;

function assert(condition: boolean, testName: string, detail?: string) {
  if (condition) {
    passed++;
    console.log(`  [PASS] ${testName}`);
  } else {
    failed++;
    console.error(`  [FAIL] ${testName}${detail ? ` -> ${detail}` : ''}`);
  }
}

async function setupFixtures() {
  console.log('\n--- SETTING UP RUNTIME RLS PHASE 1 FIXTURES ---');

  // Cleanup past artifacts
  await prisma.agent.deleteMany({ where: { name: { in: ['RT_PH1_AGENT_A', 'RT_PH1_AGENT_B', 'RT_NEW_AGENT_A'] } } });
  await prisma.userSession.deleteMany({ where: { User: { email: { in: ['rt_ph1_a@test.com', 'rt_ph1_b@test.com'] } } } });
  await prisma.userRole.deleteMany({ where: { User: { email: { in: ['rt_ph1_a@test.com', 'rt_ph1_b@test.com'] } } } });
  await prisma.user.deleteMany({ where: { email: { in: ['rt_ph1_a@test.com', 'rt_ph1_b@test.com'] } } });
  await prisma.tenantLimit.deleteMany({ where: { Tenant: { slug: { in: ['rt-ph1-tenant-a', 'rt-ph1-tenant-b'] } } } });
  await prisma.tenant.deleteMany({ where: { slug: { in: ['rt-ph1-tenant-a', 'rt-ph1-tenant-b'] } } });

  // 1. Create Tenant A and Tenant B
  tenantA = await prisma.tenant.create({
    data: {
      id: randomUUID(),
      name: 'Runtime Phase 1 Tenant A',
      slug: 'rt-ph1-tenant-a',
      status: 'active',
      updatedAt: new Date()
    }
  });

  tenantB = await prisma.tenant.create({
    data: {
      id: randomUUID(),
      name: 'Runtime Phase 1 Tenant B',
      slug: 'rt-ph1-tenant-b',
      status: 'active',
      updatedAt: new Date()
    }
  });

  // 2. Create Users
  const hashedPassword = await bcrypt.hash('SecurePassword123!', 10);

  userA = await prisma.user.create({
    data: {
      name: 'User Manager A',
      email: 'rt_ph1_a@test.com',
      password: hashedPassword,
      tenantId: tenantA.id,
      role: 'manager',
      status: 'active',
      updatedAt: new Date()
    }
  });

  userB = await prisma.user.create({
    data: {
      name: 'User Manager B',
      email: 'rt_ph1_b@test.com',
      password: hashedPassword,
      tenantId: tenantB.id,
      role: 'manager',
      status: 'active',
      updatedAt: new Date()
    }
  });

  // 3. Assign L2 roles
  const managerRole = await prisma.role.findFirst({ where: { name: 'manager' } });
  if (managerRole) {
    await prisma.userRole.createMany({
      data: [
        { userId: userA.id, roleId: managerRole.id },
        { userId: userB.id, roleId: managerRole.id }
      ]
    });
  }

  // 4. Create Active Sessions and Tokens
  tokenA = jwt.sign(
    {
      userId: userA.id,
      id: userA.id,
      email: userA.email,
      tenantId: tenantA.id,
      role: 'manager',
      roleLevel: 'L2_COMPANY',
      permissions: ['dashboard:read', 'agents:manage']
    },
    JWT_SECRET,
    { expiresIn: '1h' }
  );

  tokenB = jwt.sign(
    {
      userId: userB.id,
      id: userB.id,
      email: userB.email,
      tenantId: tenantB.id,
      role: 'manager',
      roleLevel: 'L2_COMPANY',
      permissions: ['dashboard:read', 'agents:manage']
    },
    JWT_SECRET,
    { expiresIn: '1h' }
  );

  sessionA = await prisma.userSession.create({
    data: {
      id: randomUUID(),
      userId: userA.id,
      tenantId: tenantA.id,
      token: tokenA,
      isActive: true,
      expiresAt: new Date(Date.now() + 3600 * 1000)
    }
  });

  sessionB = await prisma.userSession.create({
    data: {
      id: randomUUID(),
      userId: userB.id,
      tenantId: tenantB.id,
      token: tokenB,
      isActive: true,
      expiresAt: new Date(Date.now() + 3600 * 1000)
    }
  });

  // 5. Create Pre-existing Agents
  agentA = await prisma.agent.create({
    data: {
      id: 'rt-ag-a-' + randomUUID().slice(0, 8),
      name: 'RT_PH1_AGENT_A',
      tenantId: tenantA.id,
      type: 'general',
      systemPrompt: 'You are agent A',
      updatedAt: new Date()
    }
  });

  agentB = await prisma.agent.create({
    data: {
      id: 'rt-ag-b-' + randomUUID().slice(0, 8),
      name: 'RT_PH1_AGENT_B',
      tenantId: tenantB.id,
      type: 'general',
      systemPrompt: 'You are agent B',
      updatedAt: new Date()
    }
  });

  console.log('Fixtures established successfully.');
}

async function teardownFixtures() {
  console.log('\n--- TEARING DOWN RUNTIME RLS PHASE 1 FIXTURES ---');
  try {
    await prisma.agent.deleteMany({ where: { name: { in: ['RT_PH1_AGENT_A', 'RT_PH1_AGENT_B', 'RT_NEW_AGENT_A'] } } });
    await prisma.userSession.deleteMany({ where: { User: { email: { in: ['rt_ph1_a@test.com', 'rt_ph1_b@test.com'] } } } });
    await prisma.userRole.deleteMany({ where: { User: { email: { in: ['rt_ph1_a@test.com', 'rt_ph1_b@test.com'] } } } });
    await prisma.user.deleteMany({ where: { email: { in: ['rt_ph1_a@test.com', 'rt_ph1_b@test.com'] } } });
    await prisma.tenantLimit.deleteMany({ where: { Tenant: { slug: { in: ['rt-ph1-tenant-a', 'rt-ph1-tenant-b'] } } } });
    await prisma.tenant.deleteMany({ where: { slug: { in: ['rt-ph1-tenant-a', 'rt-ph1-tenant-b'] } } });
  } catch (err: any) {
    console.warn('Teardown warning:', err.message);
  }
}

async function runTests() {
  console.log('\n=== RUNNING TASK 03F RUNTIME RLS PHASE 1 TEST SUITE ===');

  // Check 1: Runtime Role Verification
  const appRoleInfo: any[] = await prismaApp.$queryRawUnsafe(
    "SELECT CURRENT_USER, SESSION_USER, current_setting('is_superuser') AS is_superuser;"
  );
  assert(
    appRoleInfo[0]?.current_user === 'v3c_app' &&
    appRoleInfo[0]?.session_user === 'v3c_app' &&
    appRoleInfo[0]?.is_superuser === 'off',
    '1. prismaApp connects under v3c_app role with is_superuser=off'
  );

  const authRoleInfo: any[] = await prismaAuth.$queryRawUnsafe(
    "SELECT CURRENT_USER, SESSION_USER, current_setting('is_superuser') AS is_superuser;"
  );
  assert(
    authRoleInfo[0]?.current_user === 'v3c_auth' &&
    authRoleInfo[0]?.session_user === 'v3c_auth' &&
    authRoleInfo[0]?.is_superuser === 'off',
    '2. prismaAuth connects under v3c_auth role with is_superuser=off'
  );

  // Check 2: Table Grant Enforcement on v3c_auth
  const authUser = await prismaAuth.user.findUnique({ where: { email: 'rt_ph1_a@test.com' } });
  assert(authUser !== null && authUser.id === userA.id, '3. prismaAuth can query User by email');

  let authAgentBlocked = false;
  try {
    await prismaAuth.agent.count();
  } catch (err: any) {
    authAgentBlocked = err.message.includes('permission denied') || err.message.includes('42501');
  }
  assert(authAgentBlocked, '4. prismaAuth is blocked from reading Agent table (SQLSTATE 42501)');

  // Check 3: Unsigned Fail-Closed Verification on prismaApp
  const unsignedCount = await prismaApp.agent.count();
  assert(unsignedCount === 0, '5. Unsigned direct query on prismaApp returns 0 rows (Fail-Closed RLS)');

  // Check 4: Fastify Login Route Verification (Uses prismaAuth)
  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: {
      email: 'rt_ph1_a@test.com',
      password: 'SecurePassword123!'
    }
  });
  const loginBody = JSON.parse(loginRes.body);
  assert(
    loginRes.statusCode === 200 && loginBody.status === 'success' && Boolean(loginBody.data?.token),
    '6. /api/auth/login succeeds using least-privileged prismaAuth client'
  );

  // Check 5: Fastify Protected Read Endpoint (GET /api/dashboard/stats) via Scoped Client
  const statsResA = await app.inject({
    method: 'GET',
    url: '/api/dashboard/stats',
    headers: {
      authorization: `Bearer ${tokenA}`
    }
  });
  const statsBodyA = JSON.parse(statsResA.body);
  assert(
    statsResA.statusCode === 200 && statsBodyA.data?.activeAgentsCount === 1,
    '7. GET /api/dashboard/stats returns exactly 1 agent for Tenant A under scoped v3c_app'
  );

  const statsResB = await app.inject({
    method: 'GET',
    url: '/api/dashboard/stats',
    headers: {
      authorization: `Bearer ${tokenB}`
    }
  });
  const statsBodyB = JSON.parse(statsResB.body);
  assert(
    statsResB.statusCode === 200 && statsBodyB.data?.activeAgentsCount === 1,
    '8. GET /api/dashboard/stats returns exactly 1 agent for Tenant B under scoped v3c_app'
  );

  // Check 6: Fastify Protected Write Endpoint (POST /api/dashboard/agents) via Scoped Client
  const createAgentRes = await app.inject({
    method: 'POST',
    url: '/api/dashboard/agents',
    headers: {
      authorization: `Bearer ${tokenA}`
    },
    payload: {
      name: 'RT_NEW_AGENT_A',
      type: 'sales',
      systemPrompt: 'Created under runtime RLS'
    }
  });
  const createAgentBody = JSON.parse(createAgentRes.body);
  assert(
    createAgentRes.statusCode === 200 && createAgentBody.data?.name === 'RT_NEW_AGENT_A',
    '9. POST /api/dashboard/agents successfully creates agent under scoped v3c_app transaction'
  );

  // Verify created agent is visible to Tenant A stats but NOT Tenant B stats
  const statsUpdatedA = await app.inject({
    method: 'GET',
    url: '/api/dashboard/stats',
    headers: { authorization: `Bearer ${tokenA}` }
  });
  const statsUpdatedB = await app.inject({
    method: 'GET',
    url: '/api/dashboard/stats',
    headers: { authorization: `Bearer ${tokenB}` }
  });
  assert(
    JSON.parse(statsUpdatedA.body).data?.activeAgentsCount === 2 &&
    JSON.parse(statsUpdatedB.body).data?.activeAgentsCount === 1,
    '10. Newly created agent is isolated to Tenant A (Tenant B activeAgentsCount remains 1)'
  );

  // Check 7: Cross-Tenant Write Attack Rejected by Database RLS Check
  let crossTenantDbCheckRejected = false;
  try {
    const scopedClientA = createScopedPrismaClient({
      tenantId: tenantA.id,
      roleLevel: 'L2_COMPANY'
    }, prismaApp);

    // Attempt to write an agent belonging to Tenant B while having Tenant A's session context
    await scopedClientA.$scopedTransaction(async (tx: any) => {
      await tx.agent.create({
        data: {
          id: randomUUID(),
          name: 'MALICIOUS_CROSS_TENANT_AGENT',
          tenantId: tenantB.id, // Target Tenant B!
          type: 'sales',
          systemPrompt: 'Should be rejected by PostgreSQL RLS check',
          updatedAt: new Date()
        }
      });
    });
  } catch (err: any) {
    crossTenantDbCheckRejected =
      err.message.includes('row-level security') ||
      err.message.includes('44500') ||
      err.message.includes('42501') ||
      err.message.includes('violates row-level security policy');
  }
  assert(
    crossTenantDbCheckRejected,
    '11. Cross-tenant INSERT into Tenant B under Tenant A context rejected by PostgreSQL RLS'
  );

  // Check 8: Concurrency Stress Test (50 Parallel Requests Alternating Between Tenants)
  console.log('  Executing 50 concurrent requests across pooled v3c_app connections...');
  const concurrentPromises = Array.from({ length: 50 }, (_, i) => {
    const isTenantA = i % 2 === 0;
    const token = isTenantA ? tokenA : tokenB;
    const expectedCount = isTenantA ? 2 : 1;
    return app.inject({
      method: 'GET',
      url: '/api/dashboard/stats',
      headers: { authorization: `Bearer ${token}` }
    }).then(res => {
      const data = JSON.parse(res.body).data;
      return data?.activeAgentsCount === expectedCount;
    });
  });

  const concurrencyResults = await Promise.all(concurrentPromises);
  const allConcurrentPassed = concurrencyResults.every(Boolean);
  assert(
    allConcurrentPassed,
    '12. 50 parallel requests across pooled connections show ZERO context leakage between tenants'
  );

  console.log(`\nRuntime RLS Phase 1 Test Results: ${passed} PASSED, ${failed} FAILED`);
}

async function main() {
  try {
    await setupFixtures();
    await runTests();
  } catch (err) {
    console.error('Test execution error:', err);
    failed++;
  } finally {
    await teardownFixtures();
    await prismaApp.$disconnect();
    await prismaAuth.$disconnect();
    await prisma.$disconnect();
    process.exit(failed > 0 ? 1 : 0);
  }
}

main();
