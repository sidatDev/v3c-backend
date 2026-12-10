import dotenv from 'dotenv';
import path from 'path';

// Load environment from backend root
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import bcrypt from 'bcrypt';
import app from '../../src/app';
import prisma, { prismaApp, prismaAuth } from '../../src/lib/prisma';

const JWT_SECRET = process.env.JWT_SECRET || 'v3c-super-secret-jwt-key-2026';

let tenantA: any;
let tenantB: any;
let userA: any;
let userB: any;
let sessionA: any;
let sessionB: any;
let tokenA: string;
let tokenB: string;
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

async function setup() {
  console.log('\n--- SETTING UP RLS HARDENING FIXTURES ---');

  // Clean old fixtures if any
  await prisma.agent.deleteMany({ where: { name: { in: ['HARDEN_AG_A', 'HARDEN_AG_B'] } } });
  await prisma.userSession.deleteMany({ where: { User: { email: { in: ['harden_a@test.com', 'harden_b@test.com', 'harden_demote@test.com'] } } } });
  await prisma.userRole.deleteMany({ where: { User: { email: { in: ['harden_a@test.com', 'harden_b@test.com', 'harden_demote@test.com'] } } } });
  await prisma.user.deleteMany({ where: { email: { in: ['harden_a@test.com', 'harden_b@test.com', 'harden_demote@test.com'] } } });
  await prisma.tenantLimit.deleteMany({ where: { Tenant: { slug: { in: ['harden-tenant-a', 'harden-tenant-b'] } } } });
  await prisma.tenant.deleteMany({ where: { slug: { in: ['harden-tenant-a', 'harden-tenant-b'] } } });

  // 1. Create Tenant A & Tenant B
  tenantA = await prisma.tenant.create({
    data: {
      id: randomUUID(),
      name: 'Hardening Tenant A',
      slug: 'harden-tenant-a',
      status: 'active',
      updatedAt: new Date()
    }
  });

  tenantB = await prisma.tenant.create({
    data: {
      id: randomUUID(),
      name: 'Hardening Tenant B',
      slug: 'harden-tenant-b',
      status: 'active',
      updatedAt: new Date()
    }
  });

  // 2. Create Users
  const passwordHash = await bcrypt.hash('HardenPass123!', 10);

  userA = await prisma.user.create({
    data: {
      name: 'Harden User A',
      email: 'harden_a@test.com',
      password: passwordHash,
      tenantId: tenantA.id,
      role: 'member', // DB level: L4_AGENT!
      status: 'active',
      updatedAt: new Date()
    }
  });

  userB = await prisma.user.create({
    data: {
      name: 'Harden User B',
      email: 'harden_b@test.com',
      password: passwordHash,
      tenantId: tenantB.id,
      role: 'manager', // DB level: L2_COMPANY
      status: 'active',
      updatedAt: new Date()
    }
  });

  const memberRole = await prisma.role.findFirst({ where: { name: 'member' } });
  const managerRole = await prisma.role.findFirst({ where: { name: 'manager' } });

  if (memberRole) {
    await prisma.userRole.create({
      data: { userId: userA.id, roleId: memberRole.id, tenantId: tenantA.id }
    });
  }
  if (managerRole) {
    await prisma.userRole.create({
      data: { userId: userB.id, roleId: managerRole.id, tenantId: tenantB.id }
    });
  }

  // 3. Create Agents
  agentA = await prisma.agent.create({
    data: {
      id: 'hd-ag-a-' + randomUUID().slice(0, 8),
      name: 'HARDEN_AG_A',
      tenantId: tenantA.id,
      type: 'general',
      systemPrompt: 'Agent A prompt',
      updatedAt: new Date()
    }
  });

  agentB = await prisma.agent.create({
    data: {
      id: 'hd-ag-b-' + randomUUID().slice(0, 8),
      name: 'HARDEN_AG_B',
      tenantId: tenantB.id,
      type: 'general',
      systemPrompt: 'Agent B prompt',
      updatedAt: new Date()
    }
  });

  // 4. Create legitimate session for User A
  tokenA = jwt.sign(
    { userId: userA.id, email: userA.email, tenantId: tenantA.id, role: 'member', roleLevel: 'L4_AGENT' },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
  sessionA = await prisma.userSession.create({
    data: { id: randomUUID(), userId: userA.id, tenantId: tenantA.id, token: tokenA, isActive: true, expiresAt: new Date(Date.now() + 3600000) }
  });

  // 5. Create legitimate session for User B
  tokenB = jwt.sign(
    { userId: userB.id, email: userB.email, tenantId: tenantB.id, role: 'manager', roleLevel: 'L2_COMPANY' },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
  sessionB = await prisma.userSession.create({
    data: { id: randomUUID(), userId: userB.id, tenantId: tenantB.id, token: tokenB, isActive: true, expiresAt: new Date(Date.now() + 3600000) }
  });

  console.log('Fixtures established successfully.');
}

async function teardown() {
  console.log('\n--- TEARING DOWN RLS HARDENING FIXTURES ---');
  try {
    await prisma.agent.deleteMany({ where: { name: { in: ['HARDEN_AG_A', 'HARDEN_AG_B'] } } });
    await prisma.userSession.deleteMany({ where: { User: { email: { in: ['harden_a@test.com', 'harden_b@test.com', 'harden_demote@test.com'] } } } });
    await prisma.userRole.deleteMany({ where: { User: { email: { in: ['harden_a@test.com', 'harden_b@test.com', 'harden_demote@test.com'] } } } });
    await prisma.user.deleteMany({ where: { email: { in: ['harden_a@test.com', 'harden_b@test.com', 'harden_demote@test.com'] } } });
    await prisma.tenantLimit.deleteMany({ where: { Tenant: { slug: { in: ['harden-tenant-a', 'harden-tenant-b'] } } } });
    await prisma.tenant.deleteMany({ where: { slug: { in: ['harden-tenant-a', 'harden-tenant-b'] } } });
  } catch (err: any) {
    console.warn('Teardown warning:', err.message);
  }
}

async function runHardeningTests() {
  console.log('\n=== RUNNING TASK 03G RLS RUNTIME HARDENING NEGATIVE TESTS ===');

  // Test 1: Forged JWT Role Elevation Attack
  // User A (member in DB) presents a signed JWT with spoofed roleLevel='L0_PLATFORM' and role='super_admin'
  const spoofedRoleToken = jwt.sign(
    {
      userId: userA.id,
      email: userA.email,
      tenantId: tenantA.id,
      role: 'super_admin',
      roleLevel: 'L0_PLATFORM',
      permissions: ['all']
    },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
  // Session established for this token
  const spoofedRoleSession = await prisma.userSession.create({
    data: {
      id: randomUUID(),
      userId: userA.id,
      tenantId: tenantA.id,
      token: spoofedRoleToken,
      isActive: true,
      expiresAt: new Date(Date.now() + 3600000)
    }
  });

  // Call super admin route - must be rejected with 403 because DB role is 'member' / 'L4_AGENT'
  const superAdminRes = await app.inject({
    method: 'GET',
    url: '/api/super-admin/tenants-usage',
    headers: { authorization: `Bearer ${spoofedRoleToken}` }
  });
  assert(
    superAdminRes.statusCode === 403,
    '1. Forged JWT super_admin claim is overwritten by live DB role (L4_AGENT) -> 403 Forbidden'
  );

  // Test 2: Forged JWT Tenant ID Claim Attack
  // User A belongs to Tenant A in DB, but presents a token with tenantId: tenantB.id
  const spoofedTenantToken = jwt.sign(
    {
      userId: userA.id,
      email: userA.email,
      tenantId: tenantB.id, // Forged tenant!
      role: 'member',
      roleLevel: 'L4_AGENT'
    },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
  await prisma.userSession.create({
    data: {
      id: randomUUID(),
      userId: userA.id,
      tenantId: tenantA.id,
      token: spoofedTenantToken,
      isActive: true,
      expiresAt: new Date(Date.now() + 3600000)
    }
  });

  // Call dashboard stats with spoofed tenant token - must return Tenant A stats (1 agent), NOT Tenant B stats
  const statsSpoofedRes = await app.inject({
    method: 'GET',
    url: '/api/dashboard/stats',
    headers: { authorization: `Bearer ${spoofedTenantToken}` }
  });
  const statsSpoofedData = JSON.parse(statsSpoofedRes.body).data;
  assert(
    statsSpoofedRes.statusCode === 200 && statsSpoofedData?.activeAgentsCount === 1,
    '2. Forged JWT tenantId claim overwritten by DB session record -> strictly returns Tenant A data'
  );

  // Test 3: Forged x-tenant-id Header Attack by L2 User
  // User B (manager for Tenant B) attempts to set x-tenant-id to Tenant A
  const spoofedHeaderRes = await app.inject({
    method: 'GET',
    url: '/api/dashboard/stats',
    headers: {
      authorization: `Bearer ${tokenB}`,
      'x-tenant-id': tenantA.id
    }
  });
  assert(
    spoofedHeaderRes.statusCode === 403,
    '3. L2 Manager sending x-tenant-id of foreign tenant rejected with 403 Forbidden'
  );

  // Test 4: Revoked Session Access Denial
  // Deactivate sessionA in database
  await prisma.userSession.update({
    where: { token: tokenA },
    data: { isActive: false }
  });
  const revokedRes = await app.inject({
    method: 'GET',
    url: '/api/dashboard/stats',
    headers: { authorization: `Bearer ${tokenA}` }
  });
  assert(
    revokedRes.statusCode === 401,
    '4. Revoked session (isActive=false) immediately rejected with 401 Unauthorized'
  );

  // Test 5: Expired Session Invalidation
  // Reactivate sessionA but set expiresAt to past date
  await prisma.userSession.update({
    where: { token: tokenA },
    data: { isActive: true, expiresAt: new Date(Date.now() - 60000) }
  });
  const expiredRes = await app.inject({
    method: 'GET',
    url: '/api/dashboard/stats',
    headers: { authorization: `Bearer ${tokenA}` }
  });
  assert(
    expiredRes.statusCode === 401,
    '5. Expired session (expiresAt < now) immediately rejected with 401 Unauthorized'
  );

  // Test 6: Suspended Account Invalidation
  // Suspend User B
  await prisma.user.update({
    where: { id: userB.id },
    data: { status: 'suspended' }
  });
  const suspendedRes = await app.inject({
    method: 'GET',
    url: '/api/dashboard/stats',
    headers: { authorization: `Bearer ${tokenB}` }
  });
  assert(
    suspendedRes.statusCode === 401,
    '6. Suspended user account (status=suspended) immediately rejected with 401 Unauthorized'
  );

  // Test 7: Immediate Mid-Session Role Demotion
  // Create a demoted user fixture
  const demoteUser = await prisma.user.create({
    data: {
      name: 'Demote Target',
      email: 'harden_demote@test.com',
      password: 'hash',
      tenantId: tenantA.id,
      role: 'manager',
      status: 'active',
      updatedAt: new Date()
    }
  });
  const managerRole = await prisma.role.findFirst({ where: { name: 'manager' } });
  const agentRole = await prisma.role.findFirst({ where: { name: 'member' } });
  if (managerRole) {
    await prisma.userRole.create({
      data: { userId: demoteUser.id, roleId: managerRole.id, tenantId: tenantA.id }
    });
  }

  const demoteToken = jwt.sign(
    { userId: demoteUser.id, email: demoteUser.email, tenantId: tenantA.id, role: 'manager', roleLevel: 'L2_COMPANY', permissions: ['team:manage'] },
    JWT_SECRET,
    { expiresIn: '1h' }
  );
  await prisma.userSession.create({
    data: { id: randomUUID(), userId: demoteUser.id, tenantId: tenantA.id, token: demoteToken, isActive: true, expiresAt: new Date(Date.now() + 3600000) }
  });

  // Verify initial access as manager succeeds (200)
  const initRes = await app.inject({
    method: 'GET',
    url: '/api/team',
    headers: { authorization: `Bearer ${demoteToken}` }
  });
  assert(initRes.statusCode === 200, '7a. Initial active manager token accesses /api/team (returns 200)');

  // Now, demote user in DB
  await prisma.userRole.deleteMany({ where: { userId: demoteUser.id } });
  if (agentRole) {
    await prisma.userRole.create({
      data: { userId: demoteUser.id, roleId: agentRole.id, tenantId: tenantA.id }
    });
  }
  await prisma.user.update({
    where: { id: demoteUser.id },
    data: { role: 'member' }
  });

  // Immediate subsequent request with SAME token must be rejected with 403 Forbidden
  const postDemoteRes = await app.inject({
    method: 'POST',
    url: '/api/team',
    headers: { authorization: `Bearer ${demoteToken}` },
    payload: { name: 'Attempt Invite', email: 'should_fail@test.com' }
  });
  assert(
    postDemoteRes.statusCode === 403,
    '7b. Immediate mid-session role demotion in DB strips team:manage and denies with 403 Forbidden'
  );

  // Test 8: Fail-Closed Direct Query on prismaApp
  const directCount = await prismaApp.agent.count();
  assert(directCount === 0, '8. Direct unauthenticated query on prismaApp returns 0 rows (Fail-Closed RLS)');

  console.log(`\nRLS Hardening Negative Tests: ${passed} PASSED, ${failed} FAILED`);
}

async function main() {
  try {
    await setup();
    await runHardeningTests();
  } catch (err: any) {
    console.error('Test execution error:', err);
    failed++;
  } finally {
    await teardown();
    await prismaApp.$disconnect();
    await prismaAuth.$disconnect();
    await prisma.$disconnect();
    process.exit(failed > 0 ? 1 : 0);
  }
}

main();
