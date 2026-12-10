import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import prisma from '../../src/lib/prisma';
import app from '../../src/app';
import { validateJobTenantContext } from '../../src/workers/index';

const JWT_SECRET = process.env.JWT_SECRET || 'v3c-super-secret-jwt-key-2026';

let tenantA: any;
let tenantB: any;
let superAdminRole: any;
let managerRole: any;
let agentRole: any;

let superAdminUser: any;
let managerUserA: any;
let agentUserA: any;
let memberUserB: any;

let tokenSuperAdmin: string;
let tokenManagerA: string;
let tokenAgentA: string;
let tokenMemberB: string;

let sessionSuperAdmin: any;
let sessionManagerA: any;
let sessionAgentA: any;
let sessionMemberB: any;

async function setup() {
  console.log('\n--- SETTING UP RBAC TEST FIXTURES ---');

  // 1. Clean previous fixtures
  await prisma.userSession.deleteMany({
    where: { User: { email: { in: ['rbac_sa@test.com', 'rbac_mgr_a@test.com', 'rbac_agent_a@test.com', 'rbac_mem_b@test.com', 'rbac_demoted@test.com', 'rbac_invited@test.com'] } } }
  });
  await prisma.userRole.deleteMany({
    where: { User: { email: { in: ['rbac_sa@test.com', 'rbac_mgr_a@test.com', 'rbac_agent_a@test.com', 'rbac_mem_b@test.com', 'rbac_demoted@test.com', 'rbac_invited@test.com'] } } }
  });
  await prisma.user.deleteMany({
    where: { email: { in: ['rbac_sa@test.com', 'rbac_mgr_a@test.com', 'rbac_agent_a@test.com', 'rbac_mem_b@test.com', 'rbac_demoted@test.com', 'rbac_invited@test.com'] } }
  });
  await prisma.tenantLimit.deleteMany({
    where: { Tenant: { slug: { in: ['rbac-tenant-a', 'rbac-tenant-b'] } } }
  });
  await prisma.tenant.deleteMany({
    where: { slug: { in: ['rbac-tenant-a', 'rbac-tenant-b'] } }
  });

  // 2. Fetch or seed system roles
  superAdminRole = await prisma.role.findFirst({
    where: { name: 'super_admin' }
  });
  if (!superAdminRole) {
    superAdminRole = await prisma.role.create({
      data: {
        id: randomUUID(),
        name: 'super_admin',
        level: 'L0_PLATFORM',
        isSystem: true
      }
    });
  }

  managerRole = await prisma.role.findFirst({
    where: { name: 'manager', isSystem: true }
  });
  if (!managerRole) {
    managerRole = await prisma.role.create({
      data: {
        id: randomUUID(),
        name: 'manager',
        level: 'L2_COMPANY',
        isSystem: true
      }
    });
  }

  agentRole = await prisma.role.findFirst({
    where: { name: 'member', isSystem: true }
  });
  if (!agentRole) {
    agentRole = await prisma.role.create({
      data: {
        id: randomUUID(),
        name: 'member',
        level: 'L4_AGENT',
        isSystem: true
      }
    });
  }

  // Ensure manager and agent have permissions in RolePermission
  const teamManagePerm = await prisma.permission.findFirst({ where: { resource: 'team', action: 'manage' } });
  const teamViewPerm = await prisma.permission.findFirst({ where: { resource: 'team', action: 'view' } });
  const rolesManagePerm = await prisma.permission.findFirst({ where: { resource: 'roles', action: 'manage' } });

  if (teamManagePerm) {
    await prisma.rolePermission.upsert({
      where: { roleId_permissionId: { roleId: managerRole.id, permissionId: teamManagePerm.id } },
      update: {},
      create: { roleId: managerRole.id, permissionId: teamManagePerm.id }
    });
  }
  if (rolesManagePerm) {
    await prisma.rolePermission.upsert({
      where: { roleId_permissionId: { roleId: managerRole.id, permissionId: rolesManagePerm.id } },
      update: {},
      create: { roleId: managerRole.id, permissionId: rolesManagePerm.id }
    });
  }
  if (teamViewPerm) {
    await prisma.rolePermission.upsert({
      where: { roleId_permissionId: { roleId: agentRole.id, permissionId: teamViewPerm.id } },
      update: {},
      create: { roleId: agentRole.id, permissionId: teamViewPerm.id }
    });
  }

  // 3. Create Tenants A and B
  tenantA = await prisma.tenant.create({
    data: { id: randomUUID(), name: 'RBAC Tenant A', slug: 'rbac-tenant-a', status: 'active', updatedAt: new Date() }
  });
  tenantB = await prisma.tenant.create({
    data: { id: randomUUID(), name: 'RBAC Tenant B', slug: 'rbac-tenant-b', status: 'active', updatedAt: new Date() }
  });

  // 4. Create Users
  // 4.1 L0 Super Admin
  superAdminUser = await prisma.user.create({
    data: {
      name: 'Super Admin User',
      email: 'rbac_sa@test.com',
      password: 'hashedpassword',
      role: 'super_admin',
      status: 'active',
      tenantId: null,
      updatedAt: new Date()
    }
  });
  await prisma.userRole.create({
    data: { userId: superAdminUser.id, roleId: superAdminRole.id, tenantId: null }
  });

  // 4.2 L2 Company Manager in Tenant A
  managerUserA = await prisma.user.create({
    data: {
      name: 'Manager User A',
      email: 'rbac_mgr_a@test.com',
      password: 'hashedpassword',
      role: 'manager',
      status: 'active',
      tenantId: tenantA.id,
      updatedAt: new Date()
    }
  });
  await prisma.userRole.create({
    data: { userId: managerUserA.id, roleId: managerRole.id, tenantId: tenantA.id }
  });

  // 4.3 L4 Agent in Tenant A
  agentUserA = await prisma.user.create({
    data: {
      name: 'Agent User A',
      email: 'rbac_agent_a@test.com',
      password: 'hashedpassword',
      role: 'member',
      status: 'active',
      tenantId: tenantA.id,
      updatedAt: new Date()
    }
  });
  await prisma.userRole.create({
    data: { userId: agentUserA.id, roleId: agentRole.id, tenantId: tenantA.id }
  });

  // 4.4 Member in Tenant B
  memberUserB = await prisma.user.create({
    data: {
      name: 'Member User B',
      email: 'rbac_mem_b@test.com',
      password: 'hashedpassword',
      role: 'member',
      status: 'active',
      tenantId: tenantB.id,
      updatedAt: new Date()
    }
  });
  await prisma.userRole.create({
    data: { userId: memberUserB.id, roleId: agentRole.id, tenantId: tenantB.id }
  });

  // 5. Generate Tokens
  tokenSuperAdmin = jwt.sign(
    { userId: superAdminUser.id, email: superAdminUser.email, role: 'super_admin', roleLevel: 'L0_PLATFORM', tenantId: null, permissions: ['all'] },
    JWT_SECRET,
    { expiresIn: '1h' }
  );

  tokenManagerA = jwt.sign(
    { userId: managerUserA.id, email: managerUserA.email, role: 'manager', roleLevel: 'L2_COMPANY', tenantId: tenantA.id, permissions: ['team:manage', 'roles:manage'] },
    JWT_SECRET,
    { expiresIn: '1h' }
  );

  tokenAgentA = jwt.sign(
    { userId: agentUserA.id, email: agentUserA.email, role: 'member', roleLevel: 'L4_AGENT', tenantId: tenantA.id, permissions: ['conversations:view', 'leads:view'] },
    JWT_SECRET,
    { expiresIn: '1h' }
  );

  tokenMemberB = jwt.sign(
    { userId: memberUserB.id, email: memberUserB.email, role: 'member', roleLevel: 'L4_AGENT', tenantId: tenantB.id, permissions: ['conversations:view'] },
    JWT_SECRET,
    { expiresIn: '1h' }
  );

  // 6. Create Sessions in DB
  const exp = new Date(Date.now() + 3600000);
  sessionSuperAdmin = await prisma.userSession.create({
    data: { id: randomUUID(), userId: superAdminUser.id, token: tokenSuperAdmin, isActive: true, expiresAt: exp }
  });
  sessionManagerA = await prisma.userSession.create({
    data: { id: randomUUID(), userId: managerUserA.id, token: tokenManagerA, isActive: true, expiresAt: exp }
  });
  sessionAgentA = await prisma.userSession.create({
    data: { id: randomUUID(), userId: agentUserA.id, token: tokenAgentA, isActive: true, expiresAt: exp }
  });
  sessionMemberB = await prisma.userSession.create({
    data: { id: randomUUID(), userId: memberUserB.id, token: tokenMemberB, isActive: true, expiresAt: exp }
  });

  console.log('[SETUP] RBAC test fixtures ready.');
}

async function teardown() {
  console.log('\n--- CLEANING UP RBAC FIXTURES ---');
  try {
    await prisma.userSession.deleteMany({
      where: { User: { email: { in: ['rbac_sa@test.com', 'rbac_mgr_a@test.com', 'rbac_agent_a@test.com', 'rbac_mem_b@test.com', 'rbac_demoted@test.com', 'rbac_invited@test.com'] } } }
    });
    await prisma.userRole.deleteMany({
      where: { User: { email: { in: ['rbac_sa@test.com', 'rbac_mgr_a@test.com', 'rbac_agent_a@test.com', 'rbac_mem_b@test.com', 'rbac_demoted@test.com', 'rbac_invited@test.com'] } } }
    });
    await prisma.teamMember.deleteMany({
      where: { User: { email: { in: ['rbac_sa@test.com', 'rbac_mgr_a@test.com', 'rbac_agent_a@test.com', 'rbac_mem_b@test.com', 'rbac_demoted@test.com', 'rbac_invited@test.com'] } } }
    });
    await prisma.user.deleteMany({
      where: { email: { in: ['rbac_sa@test.com', 'rbac_mgr_a@test.com', 'rbac_agent_a@test.com', 'rbac_mem_b@test.com', 'rbac_demoted@test.com', 'rbac_invited@test.com'] } }
    });
    await prisma.role.deleteMany({
      where: { name: { in: ['RBAC_TEST_CUSTOM_ROLE_L0', 'RBAC_TEST_CUSTOM_ROLE_L4'] } }
    });
    await prisma.tenantLimit.deleteMany({
      where: { Tenant: { slug: { in: ['rbac-tenant-a', 'rbac-tenant-b'] } } }
    });
    await prisma.tenant.deleteMany({
      where: { slug: { in: ['rbac-tenant-a', 'rbac-tenant-b'] } }
    });
    console.log('[TEARDOWN] RBAC fixtures cleaned up.');
  } catch (err: any) {
    console.warn('[TEARDOWN] Cleanup warning:', err.message);
  } finally {
    try {
      await app.close();
    } catch (_) {}
    await prisma.$disconnect();
  }
}

async function runTests() {
  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, testName: string, detail?: string) {
    if (condition) {
      console.log(`  [PASS] ${testName}`);
      passed++;
    } else {
      console.error(`  [FAIL] ${testName}${detail ? ' - ' + detail : ''}`);
      failed++;
    }
  }

  await app.ready();

  console.log('\n========================================');
  console.log('1. TEST: L0–L4 Role Matrix Access');
  console.log('========================================');
  {
    // 1.1 L0 Super Admin accessing super-admin route -> 200
    const r1 = await app.inject({
      method: 'GET',
      url: '/api/super-admin/tenants-usage',
      headers: { authorization: `Bearer ${tokenSuperAdmin}` }
    });
    assert(r1.statusCode === 200, 'L0 Super Admin can access /api/super-admin/tenants-usage (returns 200)', `got ${r1.statusCode}`);

    // 1.2 L2 Company Manager accessing super-admin route -> 403
    const r2 = await app.inject({
      method: 'GET',
      url: '/api/super-admin/tenants-usage',
      headers: { authorization: `Bearer ${tokenManagerA}` }
    });
    assert(r2.statusCode === 403, 'L2 Company Manager is blocked from /api/super-admin/tenants-usage (returns 403)', `got ${r2.statusCode}`);

    // 1.3 L4 Agent accessing team management -> 403
    const r3 = await app.inject({
      method: 'POST',
      url: '/api/team',
      headers: { authorization: `Bearer ${tokenAgentA}` },
      payload: { name: 'Unauthorized User', email: 'rbac_invited@test.com' }
    });
    assert(r3.statusCode === 403, 'L4 Agent cannot invite team members (returns 403)', `got ${r3.statusCode}`);

    // 1.4 L4 Agent accessing role creation -> 403
    const r4 = await app.inject({
      method: 'POST',
      url: '/api/roles',
      headers: { authorization: `Bearer ${tokenAgentA}` },
      payload: { name: 'Unauthorized Role' }
    });
    assert(r4.statusCode === 403, 'L4 Agent cannot create custom roles (returns 403)', `got ${r4.statusCode}`);
  }

  console.log('\n========================================');
  console.log('2. TEST: Privilege Escalation Prevention (BLOCKER-04)');
  console.log('========================================');
  {
    // 2.1 L2 Company Manager attempting to invite a user with Super Admin role -> 403
    const r1 = await app.inject({
      method: 'POST',
      url: '/api/team',
      headers: { authorization: `Bearer ${tokenManagerA}` },
      payload: {
        name: 'Hacked Super Admin',
        email: 'rbac_invited@test.com',
        roleId: superAdminRole.id
      }
    });
    assert(r1.statusCode === 403, 'L2 Manager cannot assign Super Admin role to invitee (returns 403)', `got ${r1.statusCode}`);

    // 2.2 L2 Company Manager attempting to update Agent to Super Admin role -> 403
    const r2 = await app.inject({
      method: 'PUT',
      url: `/api/team/${agentUserA.id}`,
      headers: { authorization: `Bearer ${tokenManagerA}` },
      payload: {
        roleId: superAdminRole.id
      }
    });
    assert(r2.statusCode === 403, 'L2 Manager cannot escalate Agent to Super Admin role (returns 403)', `got ${r2.statusCode}`);

    // 2.3 L2 Company Manager attempting to modify their OWN role -> 403
    const r3 = await app.inject({
      method: 'PUT',
      url: `/api/team/${managerUserA.id}`,
      headers: { authorization: `Bearer ${tokenManagerA}` },
      payload: {
        name: 'Modified Name'
      }
    });
    assert(r3.statusCode === 403, 'User cannot modify their own account/role via /api/team/:id (returns 403)', `got ${r3.statusCode}`);

    // 2.4 L2 Company Manager attempting to create a custom role with level L0_PLATFORM -> 403
    const r4 = await app.inject({
      method: 'POST',
      url: '/api/roles',
      headers: { authorization: `Bearer ${tokenManagerA}` },
      payload: {
        name: 'RBAC_TEST_CUSTOM_ROLE_L0',
        level: 'L0_PLATFORM'
      }
    });
    assert(r4.statusCode === 403, 'L2 Manager cannot create custom role with level L0_PLATFORM (returns 403)', `got ${r4.statusCode}`);
  }

  console.log('\n========================================');
  console.log('3. TEST: Immediate Role Demotion & Permission Invalidation (3.2-AUT-15)');
  console.log('========================================');
  {
    // Create a temporary user originally seeded as manager
    const demotedUser = await prisma.user.create({
      data: {
        name: 'Demoted User',
        email: 'rbac_demoted@test.com',
        password: 'hashedpassword',
        role: 'manager',
        status: 'active',
        tenantId: tenantA.id,
        updatedAt: new Date()
      }
    });
    await prisma.userRole.create({
      data: { userId: demotedUser.id, roleId: managerRole.id, tenantId: tenantA.id }
    });

    // Token issued with manager role
    const tokenDemoted = jwt.sign(
      { userId: demotedUser.id, email: demotedUser.email, role: 'manager', roleLevel: 'L2_COMPANY', tenantId: tenantA.id, permissions: ['team:manage', 'roles:manage'] },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    const sessionDemoted = await prisma.userSession.create({
      data: { id: randomUUID(), userId: demotedUser.id, token: tokenDemoted, isActive: true, expiresAt: new Date(Date.now() + 3600000) }
    });

    // Verify initial access as manager -> 200
    const rInit = await app.inject({
      method: 'GET',
      url: '/api/team',
      headers: { authorization: `Bearer ${tokenDemoted}` }
    });
    assert(rInit.statusCode === 200, 'Initial manager token can access /api/team (returns 200)', `got ${rInit.statusCode}`);

    // Now, demote user to agent via team update endpoint or DB
    // Demote role in DB to agentRole
    await prisma.userRole.deleteMany({ where: { userId: demotedUser.id } });
    await prisma.userRole.create({
      data: { userId: demotedUser.id, roleId: agentRole.id, tenantId: tenantA.id }
    });
    await prisma.user.update({
      where: { id: demotedUser.id },
      data: { role: 'member' }
    });

    // On the very next request using the SAME unchanged JWT token:
    // Dynamic role resolution in auth middleware MUST evaluate them as L4_AGENT and deny access to team:manage!
    const rDemoted = await app.inject({
      method: 'POST',
      url: '/api/team',
      headers: { authorization: `Bearer ${tokenDemoted}` },
      payload: { name: 'Attempt After Demotion', email: 'rbac_invited@test.com' }
    });
    assert(rDemoted.statusCode === 403, 'Demoted user token immediately denied access to /api/team POST (returns 403)', `got ${rDemoted.statusCode}`);
  }

  console.log('\n========================================');
  console.log('4. TEST: Suspended / Inactive User Access Denial (3.2-AUT-14)');
  console.log('========================================');
  {
    // Suspend agentUserA
    await prisma.user.update({
      where: { id: agentUserA.id },
      data: { status: 'suspended' }
    });

    // Subsequent request with agent token MUST be denied with 401
    const rSuspended = await app.inject({
      method: 'GET',
      url: '/api/dashboard/stats',
      headers: { authorization: `Bearer ${tokenAgentA}` }
    });
    assert(rSuspended.statusCode === 401, 'Suspended user token is immediately rejected with 401 Unauthorized', `got ${rSuspended.statusCode}`);

    // Restore active status
    await prisma.user.update({
      where: { id: agentUserA.id },
      data: { status: 'active' }
    });
  }

  console.log('\n========================================');
  console.log('5. TEST: Cross-Tenant Access Denial');
  console.log('========================================');
  {
    // Manager A tries to view or update Member B (in Tenant B)
    const r1 = await app.inject({
      method: 'PUT',
      url: `/api/team/${memberUserB.id}`,
      headers: { authorization: `Bearer ${tokenManagerA}` },
      payload: { name: 'Hacked Name' }
    });
    assert(r1.statusCode === 404, 'Manager A cannot modify Member B in Tenant B (returns 404 Not Found)', `got ${r1.statusCode}`);

    const r2 = await app.inject({
      method: 'DELETE',
      url: `/api/team/${memberUserB.id}`,
      headers: { authorization: `Bearer ${tokenManagerA}` }
    });
    assert(r2.statusCode === 404, 'Manager A cannot disable Member B in Tenant B (returns 404 Not Found)', `got ${r2.statusCode}`);
  }

  console.log('\n========================================');
  console.log('6. TEST: Background Worker Tenant Authorization');
  console.log('========================================');
  {
    // 6.1 Worker job with valid active tenant -> passes validation
    let validPassed = false;
    try {
      const validResult = await validateJobTenantContext({
        id: 'job-1',
        queueName: 'conversation',
        data: { tenantId: tenantA.id }
      } as any);
      validPassed = validResult === true;
    } catch (_) {
      validPassed = false;
    }
    assert(validPassed, 'Worker job with valid active tenant passes authorization check');

    // 6.2 Worker job without tenantId on tenant-scoped queue -> throws error
    let missingFailed = false;
    try {
      await validateJobTenantContext({
        id: 'job-2',
        queueName: 'conversation',
        data: {} // missing tenantId
      } as any);
    } catch (err: any) {
      missingFailed = err.message.includes('lacks required tenantId');
    }
    assert(missingFailed, 'Worker job without tenantId is rejected by worker authorization guard');

    // 6.3 Worker job with non-existent tenant -> throws error
    let nonexistentFailed = false;
    try {
      await validateJobTenantContext({
        id: 'job-3',
        queueName: 'conversation',
        data: { tenantId: '00000000-0000-0000-0000-000000000000' }
      } as any);
    } catch (err: any) {
      nonexistentFailed = err.message.includes('not found');
    }
    assert(nonexistentFailed, 'Worker job with non-existent tenant is rejected by worker authorization guard');
  }

  console.log('\n========================================');
  console.log('7. TEST: Authorized Workflows Preservation');
  console.log('========================================');
  {
    // L2 Manager A can view their team list -> 200
    const rTeam = await app.inject({
      method: 'GET',
      url: '/api/team',
      headers: { authorization: `Bearer ${tokenManagerA}` }
    });
    assert(rTeam.statusCode === 200, 'L2 Manager can view their own team list (returns 200)', `got ${rTeam.statusCode}`);

    // L2 Manager A can create a custom role with L4 level -> 201
    const rCreateRole = await app.inject({
      method: 'POST',
      url: '/api/roles',
      headers: { authorization: `Bearer ${tokenManagerA}` },
      payload: {
        name: 'RBAC_TEST_CUSTOM_ROLE_L4',
        level: 'L4_AGENT',
        description: 'Authorized custom agent role'
      }
    });
    assert(rCreateRole.statusCode === 201, 'L2 Manager can create an authorized L4 custom role (returns 201)', `got ${rCreateRole.statusCode}`);
  }

  console.log('\n========================================');
  console.log(`TOTAL TESTS: ${passed + failed} | PASSED: ${passed} | FAILED: ${failed}`);
  console.log('========================================\n');

  if (failed > 0) {
    throw new Error(`${failed} RBAC tests failed!`);
  }
}

async function main() {
  try {
    await setup();
    await runTests();
  } finally {
    await teardown();
  }
}

main().catch((err) => {
  console.error('[RBAC TEST RUNNER ERROR]', err);
  process.exit(1);
});
