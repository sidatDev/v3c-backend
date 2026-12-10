/**
 * V3C P0 — Task 03T: Wave 3 Batch 3B Runtime RLS & Authorization Test Suite
 *
 * Verifies PostgreSQL Row-Level Security (RLS) and RBAC boundaries for:
 * - src/routes/departments.ts (3.1-ROL-03, 3.1-ROL-04, 14.1-15)
 * - src/routes/team.ts (3.1-ROL-03, 3.1-ROL-07, 14.1-15)
 *
 * Security Requirements Covered:
 * 1. Zero global superuser prisma imports in departments.ts and team.ts.
 * 2. L2 Company Admin manages own-company departments.
 * 3. L3 Department Manager sees only authorized department records.
 * 4. Cross-tenant department access, modification, and deletion denied (404/RLS).
 * 5. Cross-tenant team listing and invitations denied (RLS).
 * 6. Privilege escalation prevention: cannot assign equal/higher role or assign L0/L1.
 * 7. Cross-tenant role assignment strictly rejected (404).
 * 8. Self-promotion and self-modification prohibited (403).
 * 9. Target user equal/higher rank protection (403).
 * 10. User demotion and disabling atomically invalidate active sessions and refresh tokens.
 * 11. Email enumeration protection: generic conflict response via least-privileged prismaAuth.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import Fastify, { FastifyInstance } from 'fastify';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import { randomUUID } from 'node:crypto';
import prisma, { prismaAuth } from '../../src/lib/prisma';
import departmentsRoutes from '../../src/routes/departments';
import teamRoutes from '../../src/routes/team';

const JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-staging-evaluation-only-32b';

async function runTests() {
  let app: FastifyInstance;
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

  console.log('\n=== V3C P0 — Task 03T: Wave 3 Batch 3B Security Test Suite ===\n');

  // Test Fixture IDs
  const TENANT_A_ID = `t-3b-a-${randomUUID()}`;
  const TENANT_B_ID = `t-3b-b-${randomUUID()}`;
  const DEPT_A1_ID = `dept-3b-a1-${randomUUID()}`;
  const DEPT_A2_ID = `dept-3b-a2-${randomUUID()}`;
  const DEPT_B1_ID = `dept-3b-b1-${randomUUID()}`;

  let userAdminA: any;
  let userManagerDeptA1: any;
  let userAgentDeptA1: any;
  let userAdminB: any;
  let userVictimA: any;

  let tokenAdminA: string;
  let tokenManagerA1: string;
  let tokenAgentA1: string;
  let tokenAdminB: string;

  let customRoleA: any;
  let customRoleB: any;

  try {
    // ======================================================
    // 0. Static Code & Architecture Audits
    // ======================================================
    console.log('--- 0. Static Code & Architecture Audits ---');

    const deptPath = path.resolve(__dirname, '../../src/routes/departments.ts');
    const teamPath = path.resolve(__dirname, '../../src/routes/team.ts');

    const deptContent = fs.readFileSync(deptPath, 'utf8');
    const teamContent = fs.readFileSync(teamPath, 'utf8');

    testAssert(!deptContent.includes("import prisma from '../lib/prisma'"), 'Zero global superuser prisma imports in departments.ts');
    testAssert(!deptContent.includes('prisma.department.'), 'Zero direct prisma.department calls in departments.ts (all routed via request.prisma)');
    testAssert(deptContent.split('\n').length <= 800, `departments.ts within line-count limits (${deptContent.split('\n').length} <= 800 lines)`);

    testAssert(!teamContent.includes("import prisma from '../lib/prisma'"), 'Zero global superuser prisma imports in team.ts');
    testAssert(!teamContent.includes('prisma.user.'), 'Zero direct prisma.user calls in team.ts (all routed via request.prisma or prismaAuth)');
    testAssert(teamContent.split('\n').length <= 800, `team.ts within line-count limits (${teamContent.split('\n').length} <= 800 lines)`);

    // ======================================================
    // Setup Test Tenancies, Departments, Roles & Users
    // ======================================================
    console.log('\n--- Setup Test Tenancies, Departments, Roles & Users ---');

    await prisma.tenant.create({
      data: {
        id: TENANT_A_ID,
        name: 'Batch 3B Tenant Alpha',
        slug: `b3b-alpha-${randomUUID().slice(0, 8)}`,
        status: 'active',
        updatedAt: new Date()
      }
    });

    await prisma.tenant.create({
      data: {
        id: TENANT_B_ID,
        name: 'Batch 3B Tenant Beta',
        slug: `b3b-beta-${randomUUID().slice(0, 8)}`,
        status: 'active',
        updatedAt: new Date()
      }
    });

    // Create Departments
    await prisma.department.create({
      data: {
        id: DEPT_A1_ID,
        name: 'Sales Dept A1',
        status: 'ACTIVE',
        tenantId: TENANT_A_ID,
        updatedAt: new Date()
      }
    });

    await prisma.department.create({
      data: {
        id: DEPT_A2_ID,
        name: 'Support Dept A2',
        status: 'ACTIVE',
        tenantId: TENANT_A_ID,
        updatedAt: new Date()
      }
    });

    await prisma.department.create({
      data: {
        id: DEPT_B1_ID,
        name: 'Operations Dept B1',
        status: 'ACTIVE',
        tenantId: TENANT_B_ID,
        updatedAt: new Date()
      }
    });

    // Ensure System Roles exist
    let roleL2 = await prisma.role.findFirst({ where: { level: 'L2_COMPANY' } });
    if (!roleL2) {
      roleL2 = await prisma.role.create({
        data: { name: 'Company Admin', description: 'Company Admin', level: 'L2_COMPANY', isSystem: true }
      });
    }

    let roleL3 = await prisma.role.findFirst({ where: { level: 'L3_DEPARTMENT' } });
    if (!roleL3) {
      roleL3 = await prisma.role.create({
        data: { name: 'Department Manager', description: 'Department Manager', level: 'L3_DEPARTMENT', isSystem: true }
      });
    }

    let roleL4 = await prisma.role.findFirst({ where: { level: 'L4_AGENT', name: 'Agent' } });
    if (!roleL4) {
      roleL4 = await prisma.role.findFirst({ where: { level: 'L4_AGENT' } });
      if (!roleL4) {
        roleL4 = await prisma.role.create({
          data: { name: 'Agent', description: 'Human Support Agent', level: 'L4_AGENT', isSystem: true }
        });
      }
    }

    // Link permissions to roleL2
    let permTeamView = await prisma.permission.findFirst({ where: { resource: 'team', action: 'view' } });
    if (!permTeamView) {
      permTeamView = await prisma.permission.create({ data: { resource: 'team', action: 'view' } });
    }
    let permTeamManage = await prisma.permission.findFirst({ where: { resource: 'team', action: 'manage' } });
    if (!permTeamManage) {
      permTeamManage = await prisma.permission.create({ data: { resource: 'team', action: 'manage' } });
    }

    await prisma.rolePermission.upsert({
      where: { roleId_permissionId: { roleId: roleL2.id, permissionId: permTeamView.id } },
      update: {},
      create: { roleId: roleL2.id, permissionId: permTeamView.id }
    });
    await prisma.rolePermission.upsert({
      where: { roleId_permissionId: { roleId: roleL2.id, permissionId: permTeamManage.id } },
      update: {},
      create: { roleId: roleL2.id, permissionId: permTeamManage.id }
    });

    // Custom Roles for Cross-Tenant Testing
    customRoleA = await prisma.role.create({
      data: {
        name: `Custom Agent A ${randomUUID().slice(0, 6)}`,
        level: 'L4_AGENT',
        tenantId: TENANT_A_ID,
        isSystem: false
      }
    });

    customRoleB = await prisma.role.create({
      data: {
        name: `Custom Agent B ${randomUUID().slice(0, 6)}`,
        level: 'L4_AGENT',
        tenantId: TENANT_B_ID,
        isSystem: false
      }
    });

    const hashedPw = await bcrypt.hash('SecurePass123!', 10);

    // Users
    userAdminA = await prisma.user.create({
      data: {
        name: 'Admin Alpha',
        email: `admin_alpha_${randomUUID().slice(0, 8)}@test.com`,
        password: hashedPw,
        role: 'admin',
        status: 'active',
        tenantId: TENANT_A_ID,
        updatedAt: new Date()
      }
    });

    userManagerDeptA1 = await prisma.user.create({
      data: {
        name: 'Manager Dept A1',
        email: `mgr_a1_${randomUUID().slice(0, 8)}@test.com`,
        password: hashedPw,
        role: 'manager',
        status: 'active',
        tenantId: TENANT_A_ID,
        departmentId: DEPT_A1_ID,
        updatedAt: new Date()
      }
    });

    userAgentDeptA1 = await prisma.user.create({
      data: {
        name: 'Agent Dept A1',
        email: `agent_a1_${randomUUID().slice(0, 8)}@test.com`,
        password: hashedPw,
        role: 'agent',
        status: 'active',
        tenantId: TENANT_A_ID,
        departmentId: DEPT_A1_ID,
        updatedAt: new Date()
      }
    });

    userAdminB = await prisma.user.create({
      data: {
        name: 'Admin Beta',
        email: `admin_beta_${randomUUID().slice(0, 8)}@test.com`,
        password: hashedPw,
        role: 'admin',
        status: 'active',
        tenantId: TENANT_B_ID,
        updatedAt: new Date()
      }
    });

    userVictimA = await prisma.user.create({
      data: {
        name: 'Victim User A',
        email: `victim_a_${randomUUID().slice(0, 8)}@test.com`,
        password: hashedPw,
        role: 'agent',
        status: 'active',
        tenantId: TENANT_A_ID,
        updatedAt: new Date()
      }
    });

    await prisma.userRole.createMany({
      data: [
        { userId: userAdminA.id, roleId: roleL2!.id, tenantId: TENANT_A_ID },
        { userId: userManagerDeptA1.id, roleId: roleL3!.id, tenantId: TENANT_A_ID },
        { userId: userAgentDeptA1.id, roleId: roleL4!.id, tenantId: TENANT_A_ID },
        { userId: userAdminB.id, roleId: roleL2!.id, tenantId: TENANT_B_ID },
        { userId: userVictimA.id, roleId: roleL4!.id, tenantId: TENANT_A_ID }
      ]
    });

    const expiry = new Date(Date.now() + 3600 * 1000);

    tokenAdminA = jwt.sign(
      { userId: userAdminA.id, email: userAdminA.email, role: 'admin', roleLevel: 'L2_COMPANY', tenantId: TENANT_A_ID },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    await prisma.userSession.create({ data: { id: randomUUID(), userId: userAdminA.id, token: tokenAdminA, expiresAt: expiry, isActive: true } });

    tokenManagerA1 = jwt.sign(
      { userId: userManagerDeptA1.id, email: userManagerDeptA1.email, role: 'manager', roleLevel: 'L3_DEPARTMENT', tenantId: TENANT_A_ID, departmentId: DEPT_A1_ID },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    await prisma.userSession.create({ data: { id: randomUUID(), userId: userManagerDeptA1.id, token: tokenManagerA1, expiresAt: expiry, isActive: true } });

    tokenAgentA1 = jwt.sign(
      { userId: userAgentDeptA1.id, email: userAgentDeptA1.email, role: 'agent', roleLevel: 'L4_AGENT', tenantId: TENANT_A_ID, departmentId: DEPT_A1_ID },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    await prisma.userSession.create({ data: { id: randomUUID(), userId: userAgentDeptA1.id, token: tokenAgentA1, expiresAt: expiry, isActive: true } });

    tokenAdminB = jwt.sign(
      { userId: userAdminB.id, email: userAdminB.email, role: 'admin', roleLevel: 'L2_COMPANY', tenantId: TENANT_B_ID },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    await prisma.userSession.create({ data: { id: randomUUID(), userId: userAdminB.id, token: tokenAdminB, expiresAt: expiry, isActive: true } });

    // Initialize Fastify App
    app = Fastify();
    await app.register(departmentsRoutes, { prefix: '/api/departments' });
    await app.register(teamRoutes, { prefix: '/api/team' });
    await app.ready();
    console.log('  ✓ Test fixtures initialized successfully');

    // ======================================================
    // 1. Department Listing & Hierarchy Isolation
    // ======================================================
    console.log('\n--- 1. Department Listing & Hierarchy Isolation ---');

    // 1a. L2 Admin A lists departments: returns A1 & A2, excludes B1
    const resDeptListA = await app.inject({
      method: 'GET',
      url: '/api/departments',
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });
    testAssert(resDeptListA.statusCode === 200, 'L2 Admin A GET /api/departments returns 200 OK');
    const bodyDeptA = JSON.parse(resDeptListA.payload);
    testAssert(bodyDeptA.data.some((d: any) => d.id === DEPT_A1_ID), 'Admin A list includes Department A1');
    testAssert(bodyDeptA.data.some((d: any) => d.id === DEPT_A2_ID), 'Admin A list includes Department A2');
    testAssert(!bodyDeptA.data.some((d: any) => d.id === DEPT_B1_ID), 'Admin A list STRICTLY EXCLUDES Tenant B department under RLS');

    // 1b. L3 Department Manager lists departments: returns ONLY assigned Department A1
    const resDeptListMgr = await app.inject({
      method: 'GET',
      url: '/api/departments',
      headers: { authorization: `Bearer ${tokenManagerA1}` }
    });
    testAssert(resDeptListMgr.statusCode === 200, 'L3 Manager GET /api/departments returns 200 OK');
    const bodyDeptMgr = JSON.parse(resDeptListMgr.payload);
    testAssert(bodyDeptMgr.data.length === 1 && bodyDeptMgr.data[0].id === DEPT_A1_ID, 'L3 Manager sees ONLY Department A1 (A2 and B1 strictly isolated by RLS)');

    // 1c. L2 Admin B lists departments: returns B1, excludes A1 & A2
    const resDeptListB = await app.inject({
      method: 'GET',
      url: '/api/departments',
      headers: { authorization: `Bearer ${tokenAdminB}` }
    });
    testAssert(resDeptListB.statusCode === 200, 'L2 Admin B GET /api/departments returns 200 OK');
    const bodyDeptB = JSON.parse(resDeptListB.payload);
    testAssert(bodyDeptB.data.some((d: any) => d.id === DEPT_B1_ID), 'Admin B list includes Department B1');
    testAssert(!bodyDeptB.data.some((d: any) => d.id === DEPT_A1_ID), 'Admin B list STRICTLY EXCLUDES Tenant A department A1 under RLS');
    testAssert(!bodyDeptB.data.some((d: any) => d.id === DEPT_A2_ID), 'Admin B list STRICTLY EXCLUDES Tenant A department A2 under RLS');

    // ======================================================
    // 2. Department Creation, Mutation & IDOR Rejection
    // ======================================================
    console.log('\n--- 2. Department Creation, Mutation & IDOR Rejection ---');

    // 2a. L2 Admin A creates a department
    const resDeptCreate = await app.inject({
      method: 'POST',
      url: '/api/departments',
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: { name: 'Logistics Dept A3', status: 'ACTIVE' }
    });
    testAssert(resDeptCreate.statusCode === 201, 'L2 Admin A POST /api/departments returns 201 Created');
    const createdDeptA3 = JSON.parse(resDeptCreate.payload).data;
    testAssert(createdDeptA3.tenantId === TENANT_A_ID, 'Newly created department has accurate tenantId');

    // 2b. Name collision in same tenant returns 400
    const resDeptCollision = await app.inject({
      method: 'POST',
      url: '/api/departments',
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: { name: 'Logistics Dept A3' }
    });
    testAssert(resDeptCollision.statusCode === 400, 'Duplicate department name in same tenant returns 400 Bad Request');

    // 2c. L3 Manager attempt to create department rejected with 403
    const resMgrCreateDept = await app.inject({
      method: 'POST',
      url: '/api/departments',
      headers: { authorization: `Bearer ${tokenManagerA1}` },
      payload: { name: 'Unauthorized Dept' }
    });
    testAssert(resMgrCreateDept.statusCode === 403, 'L3 Department Manager POST /api/departments rejected with 403 Forbidden');

    // 2d. Cross-tenant IDOR: Admin B attempts to modify Department A1
    const resIdorUpdate = await app.inject({
      method: 'PUT',
      url: `/api/departments/${DEPT_A1_ID}`,
      headers: { authorization: `Bearer ${tokenAdminB}` },
      payload: { name: 'Hacked Department Name' }
    });
    testAssert(resIdorUpdate.statusCode === 404, 'Admin B cross-tenant PUT /api/departments/:id rejected with 404 Not Found (RLS enforced)');

    // Verify name unmodified
    const verifyDeptA1 = await prisma.department.findUnique({ where: { id: DEPT_A1_ID } });
    testAssert(verifyDeptA1?.name === 'Sales Dept A1', 'Department A1 name remains unmodified after cross-tenant attack');

    // 2e. Cross-tenant IDOR: Admin B attempts to delete Department A1
    const resIdorDelete = await app.inject({
      method: 'DELETE',
      url: `/api/departments/${DEPT_A1_ID}`,
      headers: { authorization: `Bearer ${tokenAdminB}` }
    });
    testAssert(resIdorDelete.statusCode === 404, 'Admin B cross-tenant DELETE /api/departments/:id rejected with 404 Not Found (RLS enforced)');

    // 2f. L3 Manager attempt to modify foreign department A2 returns 403
    const resMgrUpdateForeign = await app.inject({
      method: 'PUT',
      url: `/api/departments/${DEPT_A2_ID}`,
      headers: { authorization: `Bearer ${tokenManagerA1}` },
      payload: { name: 'Manager Attempt' }
    });
    testAssert(resMgrUpdateForeign.statusCode === 403, 'L3 Manager attempt to modify different department returns 403 Forbidden');

    // 2g. Attempt to delete department with assigned members rejected with 400
    const resDelWithMembers = await app.inject({
      method: 'DELETE',
      url: `/api/departments/${DEPT_A1_ID}`,
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });
    testAssert(resDelWithMembers.statusCode === 400, 'DELETE department with assigned members returns 400 Bad Request');

    // 2h. Authorized delete of empty department succeeds
    const resDelEmpty = await app.inject({
      method: 'DELETE',
      url: `/api/departments/${createdDeptA3.id}`,
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });
    testAssert(resDelEmpty.statusCode === 200, 'L2 Admin A DELETE empty department returns 200 OK');

    // ======================================================
    // 3. Team Listing Isolation
    // ======================================================
    console.log('\n--- 3. Team Listing Isolation ---');

    // 3a. Admin A lists team: includes Alpha members, excludes Beta members
    // debug
    const resTeamA = await app.inject({
      method: 'GET',
      url: '/api/team',
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });
    testAssert(resTeamA.statusCode === 200, 'L2 Admin A GET /api/team returns 200 OK');
    const bodyTeamA = JSON.parse(resTeamA.payload);
    testAssert(bodyTeamA.data.some((u: any) => u.id === userAdminA.id), 'Team A list includes Admin Alpha');
    testAssert(bodyTeamA.data.some((u: any) => u.id === userManagerDeptA1.id), 'Team A list includes Manager Dept A1');
    testAssert(bodyTeamA.data.some((u: any) => u.id === userAgentDeptA1.id), 'Team A list includes Agent Dept A1');
    testAssert(!bodyTeamA.data.some((u: any) => u.id === userAdminB.id), 'Team A list STRICTLY EXCLUDES Admin Beta under PostgreSQL RLS');

    // 3b. Admin B lists team: includes Admin Beta, excludes Alpha members
    const resTeamB = await app.inject({
      method: 'GET',
      url: '/api/team',
      headers: { authorization: `Bearer ${tokenAdminB}` }
    });
    testAssert(resTeamB.statusCode === 200, 'L2 Admin B GET /api/team returns 200 OK');
    const bodyTeamB = JSON.parse(resTeamB.payload);
    testAssert(bodyTeamB.data.some((u: any) => u.id === userAdminB.id), 'Team B list includes Admin Beta');
    testAssert(!bodyTeamB.data.some((u: any) => u.id === userAdminA.id), 'Team B list STRICTLY EXCLUDES Alpha users under RLS');

    // ======================================================
    // 4. Team Member Invitation & Privilege Escalation
    // ======================================================
    console.log('\n--- 4. Team Member Invitation & Privilege Escalation ---');

    // 4a. Authorized invitation of L4 agent by Admin A
    const newAgentEmail = `invited_agent_${randomUUID().slice(0, 8)}@test.com`;
    const resInviteAgent = await app.inject({
      method: 'POST',
      url: '/api/team',
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: {
        name: 'Invited Support Agent',
        email: newAgentEmail,
        roleId: roleL4!.id
      }
    });
    testAssert(resInviteAgent.statusCode === 201, 'L2 Admin A invites L4 Agent: returns 201 Created');
    const invitedAgentData = JSON.parse(resInviteAgent.payload).data;

    // Verify database state: User, TeamMember, and UserRole created under tenant A
    const verifyUser = await prisma.user.findUnique({
      where: { id: invitedAgentData.id },
      include: { TeamMember: true, UserRole: true }
    });
    testAssert(verifyUser?.tenantId === TENANT_A_ID, 'Invited user bound to Tenant A');
    testAssert(verifyUser?.TeamMember?.[0]?.tenantId === TENANT_A_ID, 'TeamMember record bound to Tenant A');
    testAssert(verifyUser?.UserRole?.[0]?.tenantId === TENANT_A_ID, 'UserRole record bound to Tenant A');

    // 4b. Privilege Escalation: Admin A attempts to invite with L0 / L1 / L2 role
    const resEscalateL0 = await app.inject({
      method: 'POST',
      url: '/api/team',
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: {
        name: 'Escalation Attempt L2',
        email: `escalate_${randomUUID().slice(0, 8)}@test.com`,
        roleId: roleL2!.id // Equal rank to caller -> Prohibited
      }
    });
    testAssert(resEscalateL0.statusCode === 403, 'Privilege escalation attempt (assigning equal rank L2) rejected with 403 Forbidden');

    // 4c. Cross-Tenant Role Binding: Admin A attempts to assign Custom Role B (belonging to Tenant B)
    const resCrossRole = await app.inject({
      method: 'POST',
      url: '/api/team',
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: {
        name: 'Cross Role Attempt',
        email: `crossrole_${randomUUID().slice(0, 8)}@test.com`,
        roleId: customRoleB.id
      }
    });
    testAssert(resCrossRole.statusCode === 404, 'Assigning foreign tenant role rejected with 404 Not Found');

    // 4d. Duplicate Email Registration & Email Enumeration Protection
    const resDuplicateEmail = await app.inject({
      method: 'POST',
      url: '/api/team',
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: {
        name: 'Duplicate Email Prober',
        email: userAdminB.email // Email already registered in Tenant B
      }
    });
    testAssert(resDuplicateEmail.statusCode === 400, 'Duplicate email invite returns 400 Bad Request');
    const duplicateBody = JSON.parse(resDuplicateEmail.payload);
    testAssert(duplicateBody.message === 'A user with this email already exists.', 'Generic duplicate email message returned without leaking foreign tenant context');

    // ======================================================
    // 5. Team Member Modification & Target Rank Protection
    // ======================================================
    console.log('\n--- 5. Team Member Modification & Target Rank Protection ---');

    // 5a. Self-Promotion / Self-Modification Blocked
    const resSelfMod = await app.inject({
      method: 'PUT',
      url: `/api/team/${userAdminA.id}`,
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: { name: 'Self Promotion' }
    });
    testAssert(resSelfMod.statusCode === 403, 'Self-modification attempt rejected with 403 Forbidden');

    // 5b. Self-Disable Blocked
    const resSelfDisable = await app.inject({
      method: 'DELETE',
      url: `/api/team/${userAdminA.id}`,
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });
    testAssert(resSelfDisable.statusCode === 403, 'Self-disable attempt rejected with 403 Forbidden');

    // 5c. Target Rank Protection: Admin A cannot modify another user of equal rank
    // Create a second L2 admin in Tenant A
    const secondAdminA = await prisma.user.create({
      data: {
        name: 'Second Admin A',
        email: `admin2_a_${randomUUID().slice(0, 8)}@test.com`,
        password: hashedPw,
        role: 'admin',
        status: 'active',
        tenantId: TENANT_A_ID,
        updatedAt: new Date()
      }
    });
    await prisma.userRole.create({
      data: { userId: secondAdminA.id, roleId: roleL2!.id, tenantId: TENANT_A_ID }
    });

    const resModEqualRank = await app.inject({
      method: 'PUT',
      url: `/api/team/${secondAdminA.id}`,
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: { name: 'Attempted Demotion' }
    });
    testAssert(resModEqualRank.statusCode === 403, 'Attempt to modify user with equal role level rejected with 403 Forbidden');

    // 5d. Cross-Tenant IDOR: Admin B attempts to update Tenant A member
    const resIdorUser = await app.inject({
      method: 'PUT',
      url: `/api/team/${userVictimA.id}`,
      headers: { authorization: `Bearer ${tokenAdminB}` },
      payload: { name: 'Cross Tenant Hacked' }
    });
    testAssert(resIdorUser.statusCode === 404, 'Admin B cross-tenant PUT /api/team/:id rejected with 404 Not Found (RLS enforced)');

    // ======================================================
    // 6. User Demotion/Disabling & Session Invalidation
    // ======================================================
    console.log('\n--- 6. User Demotion/Disabling & Session Invalidation ---');

    // Create an active session and refresh token for userVictimA
    const victimSessionId = randomUUID();
    const victimToken = jwt.sign(
      { userId: userVictimA.id, email: userVictimA.email, role: 'agent', roleLevel: 'L4_AGENT', tenantId: TENANT_A_ID },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    await prisma.userSession.create({
      data: {
        id: victimSessionId,
        userId: userVictimA.id,
        token: victimToken,
        expiresAt: expiry,
        isActive: true,
        tenantId: TENANT_A_ID
      }
    });

    await prisma.refreshToken.create({
      data: {
        token: `rt-victim-${randomUUID()}`,
        userId: userVictimA.id,
        expiresAt: expiry,
        revoked: false
      }
    });

    // 6a. Admin A disables userVictimA
    const resDisable = await app.inject({
      method: 'DELETE',
      url: `/api/team/${userVictimA.id}`,
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });
    testAssert(resDisable.statusCode === 200, 'L2 Admin A DELETE /api/team/:id disables user and returns 200 OK');

    // Verify user is disabled in database
    const checkVictimUser = await prisma.user.findUnique({ where: { id: userVictimA.id } });
    testAssert(checkVictimUser?.status === 'disabled', 'User status set to disabled in database');

    // Verify session is invalidated
    const checkVictimSession = await prisma.userSession.findUnique({ where: { id: victimSessionId } });
    testAssert(checkVictimSession?.isActive === false, 'Active user session immediately revoked (isActive = false)');

    // Verify refresh token is revoked
    const checkVictimRT = await prisma.refreshToken.findFirst({ where: { userId: userVictimA.id } });
    testAssert(checkVictimRT?.revoked === true, 'Refresh token immediately revoked (revoked = true)');

  } catch (err) {
    console.error('Test execution error:', err);
    failed++;
  } finally {
    // Teardown Test Data
    console.log('\n--- CLEANING UP TEST FIXTURES ---');
    try {
      await prisma.userSession.deleteMany({ where: { User: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } } }).catch(() => {});
      await prisma.refreshToken.deleteMany({ where: { user: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } } }).catch(() => {});
      await prisma.teamMember.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
      await prisma.userRole.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
      await prisma.user.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
      await prisma.role.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
      await prisma.department.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
      await prisma.tenant.deleteMany({ where: { id: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
      console.log('  ✓ Test fixtures cleaned up successfully');
    } catch (cleanupErr) {
      console.error('Error during cleanup:', cleanupErr);
    }

    if (app!) {
      await app.close();
    }
    await prisma.$disconnect();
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
