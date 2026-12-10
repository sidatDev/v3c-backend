/**
 * V3C P0 — Task 03V: Wave 3 Batch 3C Runtime RLS & Authorization Test Suite
 *
 * Verifies PostgreSQL Row-Level Security (RLS) and RBAC boundaries for:
 * - src/routes/roles.ts (3.1-ROL-03, 3.1-ROL-07, 3.2-AUT-15, 14.1-15)
 *
 * Security Requirements Covered:
 * 1. Zero global superuser prisma imports in roles.ts.
 * 2. L2 Company Admin creates valid tenant-scoped custom role.
 * 3. System roles (isSystem: true) are read-only and immutable for tenant users.
 * 4. Cross-tenant role access, assignment, and permission updates strictly rejected (404/RLS).
 * 5. Privilege escalation prevention: cannot create or assign roles with equal or higher rank (403).
 * 6. Self-promotion and self-role reassignments prohibited (403).
 * 7. Target user equal/higher rank protection (403).
 * 8. Permission modifications atomically invalidate active user sessions (isActive = false)
 *    and refresh tokens (revoked = true) under db.$scopedTransaction.
 * 9. Role reassignments atomically invalidate active user sessions (isActive = false)
 *    and refresh tokens (revoked = true) under db.$scopedTransaction.
 * 10. Revoked sessions immediately reject subsequent API calls (401).
 * 11. Revoked refresh tokens cannot issue new sessions (401).
 * 12. Transaction rollback: failure in transaction rolls back all mutations.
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
import rolesRoutes from '../../src/routes/roles';
import authRoutes from '../../src/routes/auth';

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

  console.log('\n=== V3C P0 — Task 03V: Wave 3 Batch 3C Security Test Suite ===\n');

  // Dynamic Fixture IDs
  const TENANT_A_ID = `t-3c-a-${randomUUID()}`;
  const TENANT_B_ID = `t-3c-b-${randomUUID()}`;

  let userAdminA: any;
  let userAgentA: any;
  let userAdminB: any;
  let userTargetA: any;

  let tokenAdminA: string;
  let tokenAgentA: string;
  let tokenAdminB: string;

  let roleCustomA: any;
  let roleCustomB: any;
  let roleSystemL2: any;
  let roleSystemL4: any;

  try {
    // ======================================================
    // 0. Static Code & Architecture Audits
    // ======================================================
    console.log('--- 0. Static Code & Architecture Audits ---');

    const rolesPath = path.resolve(__dirname, '../../src/routes/roles.ts');
    const rolesContent = fs.readFileSync(rolesPath, 'utf8');

    testAssert(!rolesContent.includes("import prisma from '../lib/prisma'"), 'Zero global superuser prisma imports in roles.ts');
    testAssert(!rolesContent.includes('prisma.role.'), 'Zero direct prisma.role calls in roles.ts (all routed via request.prisma)');
    testAssert(!rolesContent.includes('prisma.userRole.'), 'Zero direct prisma.userRole calls in roles.ts');
    testAssert(rolesContent.split('\n').length <= 800, `roles.ts within line-count limits (${rolesContent.split('\n').length} <= 800 lines)`);
    testAssert(rolesContent.includes('request.prisma'), 'roles.ts uses request.prisma under v3c_app');
    testAssert(rolesContent.includes('$scopedTransaction'), 'roles.ts uses $scopedTransaction for atomic mutations');

    // ======================================================
    // Setup Test Tenancies, Roles & Users
    // ======================================================
    console.log('\n--- Setup Test Tenancies, Roles & Users ---');

    await prisma.tenant.create({
      data: {
        id: TENANT_A_ID,
        name: 'Batch 3C Tenant Alpha',
        slug: `b3c-alpha-${randomUUID().slice(0, 8)}`,
        status: 'active',
        updatedAt: new Date()
      }
    });

    await prisma.tenant.create({
      data: {
        id: TENANT_B_ID,
        name: 'Batch 3C Tenant Beta',
        slug: `b3c-beta-${randomUUID().slice(0, 8)}`,
        status: 'active',
        updatedAt: new Date()
      }
    });

    // Ensure System Roles exist
    roleSystemL2 = await prisma.role.findFirst({ where: { name: 'manager', isSystem: true } });
    if (!roleSystemL2) {
      roleSystemL2 = await prisma.role.findFirst({ where: { name: 'Company Admin', isSystem: true } });
    }
    roleSystemL4 = await prisma.role.findFirst({ where: { name: 'Agent', isSystem: true } });
    if (!roleSystemL4) {
      roleSystemL4 = await prisma.role.findFirst({ where: { name: 'member', isSystem: true } });
    }

    testAssert(!!roleSystemL2, 'System L2 Company Admin role exists');
    testAssert(!!roleSystemL4, 'System L4 Agent role exists');

    // Create Pre-existing Custom Roles for Tenant A and Tenant B
    roleCustomA = await prisma.role.create({
      data: {
        name: `Custom Role A ${randomUUID().slice(0, 6)}`,
        description: 'Tenant A Custom Role',
        tenantId: TENANT_A_ID,
        isSystem: false,
        level: 'L4_AGENT',
        updatedAt: new Date()
      }
    });

    roleCustomB = await prisma.role.create({
      data: {
        name: `Custom Role B ${randomUUID().slice(0, 6)}`,
        description: 'Tenant B Custom Role',
        tenantId: TENANT_B_ID,
        isSystem: false,
        level: 'L4_AGENT',
        updatedAt: new Date()
      }
    });

    const hashedPw = await bcrypt.hash('StagingPassword2026!', 10);

    // Create Admin A (L2_COMPANY)
    userAdminA = await prisma.user.create({
      data: {
        name: 'Admin Alpha',
        email: `admin_3c_a_${randomUUID().slice(0, 8)}@test.com`,
        password: hashedPw,
        role: 'admin',
        status: 'active',
        tenantId: TENANT_A_ID,
        updatedAt: new Date()
      }
    });
    await prisma.userRole.create({
      data: { userId: userAdminA.id, roleId: roleSystemL2.id, tenantId: TENANT_A_ID }
    });

    // Create Agent A (L4_AGENT)
    userAgentA = await prisma.user.create({
      data: {
        name: 'Agent Alpha',
        email: `agent_3c_a_${randomUUID().slice(0, 8)}@test.com`,
        password: hashedPw,
        role: 'agent',
        status: 'active',
        tenantId: TENANT_A_ID,
        updatedAt: new Date()
      }
    });
    await prisma.userRole.create({
      data: { userId: userAgentA.id, roleId: roleSystemL4.id, tenantId: TENANT_A_ID }
    });

    // Create Admin B (L2_COMPANY in Tenant B)
    userAdminB = await prisma.user.create({
      data: {
        name: 'Admin Beta',
        email: `admin_3c_b_${randomUUID().slice(0, 8)}@test.com`,
        password: hashedPw,
        role: 'admin',
        status: 'active',
        tenantId: TENANT_B_ID,
        updatedAt: new Date()
      }
    });
    await prisma.userRole.create({
      data: { userId: userAdminB.id, roleId: roleSystemL2.id, tenantId: TENANT_B_ID }
    });

    // Create Target User A (to test assignments & revocations)
    userTargetA = await prisma.user.create({
      data: {
        name: 'Target User Alpha',
        email: `target_3c_a_${randomUUID().slice(0, 8)}@test.com`,
        password: hashedPw,
        role: 'agent',
        status: 'active',
        tenantId: TENANT_A_ID,
        updatedAt: new Date()
      }
    });
    await prisma.userRole.create({
      data: { userId: userTargetA.id, roleId: roleCustomA.id, tenantId: TENANT_A_ID }
    });

    // Generate JWTs & Sessions
    const expiry = new Date(Date.now() + 3600 * 1000);

    tokenAdminA = jwt.sign(
      { userId: userAdminA.id, email: userAdminA.email, role: 'admin', roleLevel: 'L2_COMPANY', tenantId: TENANT_A_ID, nonce: randomUUID() },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    await prisma.userSession.create({ data: { id: randomUUID(), userId: userAdminA.id, token: tokenAdminA, expiresAt: expiry, isActive: true, tenantId: TENANT_A_ID } });

    tokenAgentA = jwt.sign(
      { userId: userAgentA.id, email: userAgentA.email, role: 'agent', roleLevel: 'L4_AGENT', tenantId: TENANT_A_ID, nonce: randomUUID() },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    await prisma.userSession.create({ data: { id: randomUUID(), userId: userAgentA.id, token: tokenAgentA, expiresAt: expiry, isActive: true, tenantId: TENANT_A_ID } });

    tokenAdminB = jwt.sign(
      { userId: userAdminB.id, email: userAdminB.email, role: 'admin', roleLevel: 'L2_COMPANY', tenantId: TENANT_B_ID, nonce: randomUUID() },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    await prisma.userSession.create({ data: { id: randomUUID(), userId: userAdminB.id, token: tokenAdminB, expiresAt: expiry, isActive: true, tenantId: TENANT_B_ID } });

    // Initialize Fastify App
    app = Fastify();
    await app.register(rolesRoutes, { prefix: '/api/roles' });
    await app.register(authRoutes, { prefix: '/api/auth' });
    await app.ready();
    console.log('  ✓ Test fixtures and Fastify server initialized successfully');

    // ======================================================
    // 1. Permissions Catalog & Roles Listing Isolation
    // ======================================================
    console.log('\n--- 1. Permissions Catalog & Roles Listing Isolation ---');

    // 1a. GET /api/roles/permissions
    const resPerms = await app.inject({
      method: 'GET',
      url: '/api/roles/permissions',
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });
    testAssert(resPerms.statusCode === 200, 'GET /api/roles/permissions returns 200 OK');
    const permsBody = JSON.parse(resPerms.payload);
    testAssert(Array.isArray(permsBody.data) && permsBody.data.length > 0, 'Permissions catalog returns non-empty array of permissions');

    // 1b. GET /api/roles: Admin A sees system roles + custom role A, but NOT custom role B
    const resRolesA = await app.inject({
      method: 'GET',
      url: '/api/roles',
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });
    testAssert(resRolesA.statusCode === 200, 'Admin A GET /api/roles returns 200 OK');
    const rolesBodyA = JSON.parse(resRolesA.payload);
    const roleIdsA = rolesBodyA.data.map((r: any) => r.id);
    testAssert(roleIdsA.includes(roleSystemL2.id), 'Admin A role list includes system L2 role');
    testAssert(roleIdsA.includes(roleCustomA.id), 'Admin A role list includes own custom role A');
    testAssert(!roleIdsA.includes(roleCustomB.id), 'Admin A role list strictly excludes Tenant B custom role (RLS isolation)');

    // ======================================================
    // 2. Custom Role Creation under Scoped RLS (3.1-ROL-03)
    // ======================================================
    console.log('\n--- 2. Custom Role Creation under Scoped RLS ---');

    // 2a. L2 Company Admin creates valid tenant-scoped custom role
    const resCreateRole = await app.inject({
      method: 'POST',
      url: '/api/roles',
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: {
        name: `Tier 1 Support ${randomUUID().slice(0, 6)}`,
        description: 'First response customer care role',
        level: 'L4_AGENT',
        permissions: ['conversations:read', 'conversations:reply']
      }
    });
    testAssert(resCreateRole.statusCode === 201, 'L2 Admin A POST /api/roles creates custom role and returns 201 Created');
    const createdRoleData = JSON.parse(resCreateRole.payload).data;
    testAssert(createdRoleData.tenantId === TENANT_A_ID, 'Created custom role is strictly bound to caller tenantId');
    testAssert(createdRoleData.isSystem === false, 'Created custom role has isSystem: false');

    // 2b. Name collision in same tenant scope returns 400
    const resCollision = await app.inject({
      method: 'POST',
      url: '/api/roles',
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: {
        name: createdRoleData.name,
        level: 'L4_AGENT'
      }
    });
    testAssert(resCollision.statusCode === 400, 'Duplicate role name in same tenant returns 400 Bad Request');

    // ======================================================
    // 3. Privilege Escalation Prevention on Role Creation (3.1-ROL-07)
    // ======================================================
    console.log('\n--- 3. Privilege Escalation Prevention on Role Creation ---');

    // 3a. L2 Admin attempts to create L0_PLATFORM role -> rejected 403
    const resEscalateL0 = await app.inject({
      method: 'POST',
      url: '/api/roles',
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: {
        name: `Illegal L0 Role ${randomUUID().slice(0, 6)}`,
        level: 'L0_PLATFORM'
      }
    });
    testAssert(resEscalateL0.statusCode === 403, 'L2 Admin attempt to create L0_PLATFORM role rejected with 403 Forbidden');

    // 3b. L2 Admin attempts to create L1_GROUP role -> rejected 403
    const resEscalateL1 = await app.inject({
      method: 'POST',
      url: '/api/roles',
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: {
        name: `Illegal L1 Role ${randomUUID().slice(0, 6)}`,
        level: 'L1_GROUP'
      }
    });
    testAssert(resEscalateL1.statusCode === 403, 'L2 Admin attempt to create L1_GROUP role rejected with 403 Forbidden');

    // 3c. L2 Admin attempts to create L2_COMPANY role (equal rank) -> rejected 403
    const resEscalateL2 = await app.inject({
      method: 'POST',
      url: '/api/roles',
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: {
        name: `Illegal L2 Role ${randomUUID().slice(0, 6)}`,
        level: 'L2_COMPANY'
      }
    });
    testAssert(resEscalateL2.statusCode === 403, 'L2 Admin attempt to create equal-level L2_COMPANY role rejected with 403 Forbidden');

    // 3d. L4 Agent attempts to create custom role -> rejected 403
    const resAgentCreate = await app.inject({
      method: 'POST',
      url: '/api/roles',
      headers: { authorization: `Bearer ${tokenAgentA}` },
      payload: {
        name: `Agent Role Attempt ${randomUUID().slice(0, 6)}`,
        level: 'L4_AGENT'
      }
    });
    testAssert(resAgentCreate.statusCode === 403, 'L4 Agent attempt to create custom role rejected with 403 Forbidden');

    // ======================================================
    // 4. System Role Immutability & Cross-Tenant Updates
    // ======================================================
    console.log('\n--- 4. System Role Immutability & Cross-Tenant Updates ---');

    // 4a. Tenant Admin attempts to modify system role permissions -> rejected 403
    const resModSystem = await app.inject({
      method: 'PUT',
      url: `/api/roles/${roleSystemL2.id}/permissions`,
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: {
        permissions: ['conversations:read']
      }
    });
    testAssert(resModSystem.statusCode === 403, 'Tenant Admin attempt to modify system role rejected with 403 Forbidden');

    // 4b. Admin B attempts to modify Tenant A custom role permissions -> rejected 404 (RLS)
    const resCrossUpdate = await app.inject({
      method: 'PUT',
      url: `/api/roles/${roleCustomA.id}/permissions`,
      headers: { authorization: `Bearer ${tokenAdminB}` },
      payload: {
        permissions: ['conversations:read']
      }
    });
    testAssert(resCrossUpdate.statusCode === 404, 'Admin B cross-tenant PUT /api/roles/:id/permissions rejected with 404 Not Found (RLS enforced)');

    // ======================================================
    // 5. Permission Update & Immediate Session/Token Invalidation
    // ======================================================
    console.log('\n--- 5. Permission Update & Immediate Session/Token Invalidation ---');

    // Setup active session and refresh token for userTargetA (assigned roleCustomA)
    const targetSessionId = randomUUID();
    const targetToken = jwt.sign(
      { userId: userTargetA.id, email: userTargetA.email, role: 'agent', roleLevel: 'L4_AGENT', tenantId: TENANT_A_ID, nonce: randomUUID() },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    await prisma.userSession.create({
      data: {
        id: targetSessionId,
        userId: userTargetA.id,
        token: targetToken,
        expiresAt: expiry,
        isActive: true,
        tenantId: TENANT_A_ID
      }
    });

    const rawRefreshToken = `rt-target-${randomUUID()}`;
    const hashedRT = require('crypto').createHash('sha256').update(rawRefreshToken).digest('hex');
    await prisma.refreshToken.create({
      data: {
        token: hashedRT,
        userId: userTargetA.id,
        expiresAt: expiry,
        revoked: false
      }
    });

    // 5a. Admin A updates permissions for roleCustomA
    const resUpdatePerms = await app.inject({
      method: 'PUT',
      url: `/api/roles/${roleCustomA.id}/permissions`,
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: {
        permissions: ['conversations:read', 'conversations:reply']
      }
    });
    testAssert(resUpdatePerms.statusCode === 200, 'Admin A updates permissions on custom role A and returns 200 OK');

    // 5b. Verify UserSession is immediately invalidated (isActive = false)
    const checkTargetSession = await prisma.userSession.findUnique({ where: { id: targetSessionId } });
    testAssert(checkTargetSession?.isActive === false, 'Target user active session immediately revoked (isActive = false)');

    // 5c. Verify RefreshToken is immediately revoked (revoked = true)
    const checkTargetRT = await prisma.refreshToken.findFirst({ where: { userId: userTargetA.id, token: hashedRT } });
    testAssert(checkTargetRT?.revoked === true, 'Target user refresh token immediately revoked (revoked = true)');

    // 5d. Subsequent API call using revoked token rejected with 401
    const resRevokedCall = await app.inject({
      method: 'GET',
      url: '/api/roles/permissions',
      headers: { authorization: `Bearer ${targetToken}` }
    });
    testAssert(resRevokedCall.statusCode === 401, 'Subsequent request with revoked session token rejected with 401 Unauthorized');

    // 5e. Token refresh rotation using revoked refresh token rejected with 401
    const resRefreshRejected = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: rawRefreshToken }
    });
    testAssert(resRefreshRejected.statusCode === 401, 'Token refresh rotation using revoked refresh token rejected with 401 Unauthorized');

    // ======================================================
    // 6. Role Assignment Privilege Boundaries & Self-Promotion Blocked
    // ======================================================
    console.log('\n--- 6. Role Assignment Privilege Boundaries & Self-Promotion Blocked ---');

    // 6a. Self-reassignment blocked
    const resSelfAssign = await app.inject({
      method: 'POST',
      url: `/api/roles/users/${userAdminA.id}/assign`,
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: { roleId: roleCustomA.id }
    });
    testAssert(resSelfAssign.statusCode === 403, 'Self-role reassignment attempt rejected with 403 Forbidden');

    // 6b. Admin A attempts to assign L0_PLATFORM role to Target User -> rejected 403
    const roleSuperAdmin = await prisma.role.findFirst({ where: { isSystem: true, level: 'L0_PLATFORM' } });
    if (roleSuperAdmin) {
      const resAssignL0 = await app.inject({
        method: 'POST',
        url: `/api/roles/users/${userTargetA.id}/assign`,
        headers: { authorization: `Bearer ${tokenAdminA}` },
        payload: { roleId: roleSuperAdmin.id }
      });
      testAssert(resAssignL0.statusCode === 403, 'L2 Admin attempt to assign L0_PLATFORM role rejected with 403 Forbidden');
    }

    // 6c. Admin A attempts to assign L2_COMPANY role to Target User -> rejected 403
    const resAssignL2 = await app.inject({
      method: 'POST',
      url: `/api/roles/users/${userTargetA.id}/assign`,
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: { roleId: roleSystemL2.id }
    });
    testAssert(resAssignL2.statusCode === 403, 'L2 Admin attempt to assign equal-level L2 role rejected with 403 Forbidden');

    // 6d. Target Rank Protection: Admin A attempts to reassign another L2 Admin -> rejected 403
    const secondAdminA = await prisma.user.create({
      data: {
        name: 'Second Admin A',
        email: `admin2_3c_a_${randomUUID().slice(0, 8)}@test.com`,
        password: hashedPw,
        role: 'admin',
        status: 'active',
        tenantId: TENANT_A_ID,
        updatedAt: new Date()
      }
    });
    await prisma.userRole.create({
      data: { userId: secondAdminA.id, roleId: roleSystemL2.id, tenantId: TENANT_A_ID }
    });

    const resModEqualAdmin = await app.inject({
      method: 'POST',
      url: `/api/roles/users/${secondAdminA.id}/assign`,
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: { roleId: roleCustomA.id }
    });
    testAssert(resModEqualAdmin.statusCode === 403, 'Attempt to reassign role of equal-rank L2 Admin rejected with 403 Forbidden');

    // ======================================================
    // 7. Cross-Tenant Role Assignment Blocked (14.1-15)
    // ======================================================
    console.log('\n--- 7. Cross-Tenant Role Assignment Blocked ---');

    // 7a. Admin B attempts to assign role to Tenant A user -> rejected 404
    const resCrossAssignUser = await app.inject({
      method: 'POST',
      url: `/api/roles/users/${userTargetA.id}/assign`,
      headers: { authorization: `Bearer ${tokenAdminB}` },
      payload: { roleId: roleCustomB.id }
    });
    testAssert(resCrossAssignUser.statusCode === 404, 'Admin B cross-tenant role assignment to Tenant A user rejected with 404 Not Found');

    // 7b. Admin A attempts to assign Tenant B custom role to Tenant A user -> rejected 404
    const resCrossAssignRole = await app.inject({
      method: 'POST',
      url: `/api/roles/users/${userTargetA.id}/assign`,
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: { roleId: roleCustomB.id }
    });
    testAssert(resCrossAssignRole.statusCode === 404, 'Admin A assigning foreign Tenant B role rejected with 404 Not Found (RLS enforced)');

    // ======================================================
    // 8. Role Assignment & Session/Token Revocation Invariant
    // ======================================================
    console.log('\n--- 8. Role Assignment & Session/Token Revocation Invariant ---');

    // Setup active session and refresh token for userTargetA
    const assignSessionId = randomUUID();
    const assignToken = jwt.sign(
      { userId: userTargetA.id, email: userTargetA.email, role: 'agent', roleLevel: 'L4_AGENT', tenantId: TENANT_A_ID, nonce: randomUUID() },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    await prisma.userSession.create({
      data: {
        id: assignSessionId,
        userId: userTargetA.id,
        token: assignToken,
        expiresAt: expiry,
        isActive: true,
        tenantId: TENANT_A_ID
      }
    });

    const assignRawRT = `rt-assign-${randomUUID()}`;
    const assignHashedRT = require('crypto').createHash('sha256').update(assignRawRT).digest('hex');
    await prisma.refreshToken.create({
      data: {
        token: assignHashedRT,
        userId: userTargetA.id,
        expiresAt: expiry,
        revoked: false
      }
    });

    // 8a. Admin A assigns new custom role (created in scenario 2a) to userTargetA
    const resAssignSuccess = await app.inject({
      method: 'POST',
      url: `/api/roles/users/${userTargetA.id}/assign`,
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: { roleId: createdRoleData.id }
    });
    testAssert(resAssignSuccess.statusCode === 200, 'Admin A assigns custom role to target user and returns 200 OK');

    // 8b. Verify target user session is immediately invalidated (isActive = false)
    const checkAssignSession = await prisma.userSession.findUnique({ where: { id: assignSessionId } });
    testAssert(checkAssignSession?.isActive === false, 'Assigned user active session immediately revoked (isActive = false)');

    // 8c. Verify target user refresh token is immediately revoked (revoked = true)
    const checkAssignRT = await prisma.refreshToken.findFirst({ where: { userId: userTargetA.id, token: assignHashedRT } });
    testAssert(checkAssignRT?.revoked === true, 'Assigned user refresh token immediately revoked (revoked = true)');

    // 8d. Subsequent request with old token rejected with 401
    const resOldTokenCall = await app.inject({
      method: 'GET',
      url: '/api/roles/users',
      headers: { authorization: `Bearer ${assignToken}` }
    });
    testAssert(resOldTokenCall.statusCode === 401, 'Assigned user request with old token rejected with 401 Unauthorized');

    // 8e. Token refresh rotation rejected with 401
    const resAssignRefresh = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: { refreshToken: assignRawRT }
    });
    testAssert(resAssignRefresh.statusCode === 401, 'Token refresh rotation with revoked token rejected with 401 Unauthorized');

    // ======================================================
    // 9. Scoped Transaction Rollback Verification
    // ======================================================
    console.log('\n--- 9. Scoped Transaction Rollback Verification ---');

    // Live rollback test using createScopedPrismaClient under v3c_app
    const { createScopedPrismaClient } = require('../../src/lib/prismaScoped');
    const { prismaApp } = require('../../src/lib/prisma');

    const scopedClient = createScopedPrismaClient({
      tenantId: TENANT_A_ID,
      roleLevel: 'L2_COMPANY',
      userId: userAdminA.id
    }, prismaApp);

    const originalUserName = userTargetA.name;
    let caughtError = false;

    try {
      await scopedClient.$scopedTransaction(async (tx: any) => {
        await tx.user.update({
          where: { id: userTargetA.id },
          data: { name: 'ROLLBACK_TEST_DIRTY_NAME' }
        });
        // Deliberate failure mid-transaction
        throw new Error('SIMULATED_TRANSACTION_FAILURE');
      });
    } catch (err: any) {
      if (err.message === 'SIMULATED_TRANSACTION_FAILURE') {
        caughtError = true;
      }
    }

    const checkRollbackUser = await prisma.user.findUnique({ where: { id: userTargetA.id } });
    testAssert(caughtError, 'Intentional transaction error successfully caught');
    testAssert(checkRollbackUser?.name === originalUserName, 'Database rolled back all mutations upon mid-transaction error (atomicity confirmed)');

    // ======================================================
    // 10. Summary & Teardown
    // ======================================================
    console.log('\n--- 10. Teardown ---');

    // Clean up test fixtures safely
    await prisma.userRole.deleteMany({
      where: {
        userId: { in: [userAdminA.id, userAgentA.id, userAdminB.id, userTargetA.id, secondAdminA.id] }
      }
    });
    await prisma.userSession.deleteMany({
      where: {
        userId: { in: [userAdminA.id, userAgentA.id, userAdminB.id, userTargetA.id, secondAdminA.id] }
      }
    });
    await prisma.refreshToken.deleteMany({
      where: {
        userId: { in: [userAdminA.id, userAgentA.id, userAdminB.id, userTargetA.id, secondAdminA.id] }
      }
    });
    await prisma.user.deleteMany({
      where: {
        id: { in: [userAdminA.id, userAgentA.id, userAdminB.id, userTargetA.id, secondAdminA.id] }
      }
    });
    await prisma.rolePermission.deleteMany({
      where: {
        roleId: { in: [roleCustomA.id, roleCustomB.id, createdRoleData.id] }
      }
    });
    await prisma.role.deleteMany({
      where: {
        id: { in: [roleCustomA.id, roleCustomB.id, createdRoleData.id] }
      }
    });
    await prisma.tenant.deleteMany({
      where: {
        id: { in: [TENANT_A_ID, TENANT_B_ID] }
      }
    });

    console.log('  ✓ Test fixtures cleaned up successfully');

  } catch (err) {
    console.error('Test execution encountered fatal error:', err);
    failed++;
  } finally {
    if (app!) await app.close();
    await prisma.$disconnect();
  }

  console.log(`\n======================================================`);
  console.log(`Wave 3 Batch 3C Security Test Results: ${passed} passed, ${failed} failed`);
  console.log(`======================================================\n`);

  if (failed > 0) {
    process.exit(1);
  }
}

runTests();
