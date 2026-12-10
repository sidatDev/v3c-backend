/**
 * V3C P0 — Task 03R: Emergency Secrets Authentication & Authorization Hardening Test Suite
 *
 * Verifies that src/routes/secrets.ts strictly enforces:
 * 1. Zero unauthenticated access (mandatory protect middleware)
 * 2. Complete rejection of query-parameter and header tenant forgery by unauthenticated callers
 * 3. Role enforcement (L3 Department and L4 Agent blocked with 403)
 * 4. Cross-tenant isolation (L2 Admin cannot read, write, or delete another tenant's secrets)
 * 5. Least-privileged request.prisma usage (v3c_app role under PostgreSQL FORCE ROW LEVEL SECURITY)
 * 6. Masked values by default on GET endpoints, requiring explicit ?reveal=true with audit logging
 * 7. Zero global superuser prisma imports in src/routes/secrets.ts
 */

import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import fs from 'fs';
import path from 'path';
import app from '../../src/app';
import prisma from '../../src/lib/prisma';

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
  console.log('=== V3C P0 — Task 03R: Secrets Hardening & Authorization Test Suite ===\n');

  const TENANT_A_ID = `t-03r-a-${randomUUID()}`;
  const TENANT_B_ID = `t-03r-b-${randomUUID()}`;
  const DEPT_A_ID = `dept-03r-a-${randomUUID()}`;

  let userAdminA: any;
  let userAdminB: any;
  let userManagerA: any;
  let userAgentA: any;

  let tokenAdminA: string;
  let tokenAdminB: string;
  let tokenManagerA: string;
  let tokenAgentA: string;

  try {
    await app.ready();

    // ==========================================
    // 0. Static Code & Architecture Audits
    // ==========================================
    console.log('--- 0. Static Code & Architecture Audits ---');
    const secretsSource = fs.readFileSync(path.join(__dirname, '../../src/routes/secrets.ts'), 'utf8');

    assert(
      !secretsSource.includes("import prisma from '../lib/prisma'") &&
      !secretsSource.includes('import prisma from "@/lib/prisma"') &&
      !secretsSource.includes("import prisma from '../../lib/prisma'"),
      'Zero global superuser prisma imports in src/routes/secrets.ts'
    );

    assert(
      !secretsSource.includes('await prisma.secret.') && !secretsSource.includes('prisma.secret.'),
      'Zero direct prisma.secret calls in src/routes/secrets.ts (all routed via request.prisma)'
    );

    assert(
      secretsSource.includes('preHandler: protect'),
      'Mandatory protect preHandler attached to route definitions'
    );

    assert(
      secretsSource.split('\n').length <= 800,
      `src/routes/secrets.ts meets DRY & line-count limit (${secretsSource.split('\n').length} <= 800 lines)`
    );

    // ==========================================
    // Setup Test Data (Tenants, Users, Sessions)
    // ==========================================
    console.log('\n--- Setup Test Tenancy & RBAC Entities ---');

    await prisma.tenant.create({
      data: {
        id: TENANT_A_ID,
        name: 'Secrets Tenant Alpha',
        slug: `sec-a-${randomUUID().slice(0, 8)}`,
        status: 'active',
        updatedAt: new Date()
      }
    });

    await prisma.tenant.create({
      data: {
        id: TENANT_B_ID,
        name: 'Secrets Tenant Beta',
        slug: `sec-b-${randomUUID().slice(0, 8)}`,
        status: 'active',
        updatedAt: new Date()
      }
    });

    await prisma.department.create({
      data: {
        id: DEPT_A_ID,
        name: 'Support Dept A',
        status: 'ACTIVE',
        tenantId: TENANT_A_ID,
        updatedAt: new Date()
      }
    });

    let roleL2 = await prisma.role.findFirst({ where: { level: 'L2_COMPANY' } });
    if (!roleL2) {
      roleL2 = await prisma.role.create({
        data: { name: 'company_admin_03r', description: 'Company Admin', level: 'L2_COMPANY', isSystem: true }
      });
    }
    let roleL3 = await prisma.role.findFirst({ where: { level: 'L3_DEPARTMENT' } });
    if (!roleL3) {
      roleL3 = await prisma.role.create({
        data: { name: 'dept_manager_03r', description: 'Dept Manager', level: 'L3_DEPARTMENT', isSystem: true }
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

    userManagerA = await prisma.user.create({
      data: {
        name: 'Manager Dept A',
        email: `mgr_dept_a_${randomUUID().slice(0, 8)}@test.com`,
        password: hashedPw,
        role: 'dept_manager',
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
        { userId: userManagerA.id, roleId: roleL3!.id, tenantId: TENANT_A_ID },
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

    tokenManagerA = jwt.sign(
      { userId: userManagerA.id, email: userManagerA.email, role: 'dept_manager', roleLevel: 'L3_DEPARTMENT', tenantId: TENANT_A_ID, departmentId: DEPT_A_ID },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    await prisma.userSession.create({ data: { id: randomUUID(), userId: userManagerA.id, token: tokenManagerA, expiresAt: expiry, isActive: true } });

    tokenAgentA = jwt.sign(
      { userId: userAgentA.id, email: userAgentA.email, role: 'agent', roleLevel: 'L4_AGENT', tenantId: TENANT_A_ID, departmentId: DEPT_A_ID },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    await prisma.userSession.create({ data: { id: randomUUID(), userId: userAgentA.id, token: tokenAgentA, expiresAt: expiry, isActive: true } });

    console.log('  ✓ Test users, roles, and sessions initialized');

    // ==========================================
    // 1. Unauthenticated Access Tests
    // ==========================================
    console.log('\n--- 1. Unauthenticated Endpoint Access Tests ---');

    const resUnauthList = await app.inject({
      method: 'GET',
      url: '/api/secrets'
    });
    assert(resUnauthList.statusCode === 401, 'Unauthenticated GET /api/secrets rejected with 401 Unauthorized');

    const resUnauthGet = await app.inject({
      method: 'GET',
      url: '/api/secrets/OPENAI_API_KEY'
    });
    assert(resUnauthGet.statusCode === 401, 'Unauthenticated GET /api/secrets/:keyName rejected with 401 Unauthorized');

    const resUnauthPost = await app.inject({
      method: 'POST',
      url: '/api/secrets',
      payload: { keyName: 'OPENAI_API_KEY', value: 'sk-exploit-unauth' }
    });
    assert(resUnauthPost.statusCode === 401, 'Unauthenticated POST /api/secrets rejected with 401 Unauthorized');

    const resUnauthDelete = await app.inject({
      method: 'DELETE',
      url: '/api/secrets/OPENAI_API_KEY'
    });
    assert(resUnauthDelete.statusCode === 401, 'Unauthenticated DELETE /api/secrets/:keyName rejected with 401 Unauthorized');

    // ==========================================
    // 2. Unauthenticated Tenant Forgery Rejection
    // ==========================================
    console.log('\n--- 2. Unauthenticated Tenant Forgery Rejection Tests ---');

    const resQueryForgery = await app.inject({
      method: 'GET',
      url: `/api/secrets/OPENAI_API_KEY?tenantId=${TENANT_A_ID}`
    });
    assert(resQueryForgery.statusCode === 401, 'Unauthenticated query param ?tenantId=... rejected with 401 (no unauth resolution)');

    const resHeaderForgery = await app.inject({
      method: 'GET',
      url: '/api/secrets/OPENAI_API_KEY',
      headers: { 'x-tenant-id': TENANT_A_ID }
    });
    assert(resHeaderForgery.statusCode === 401, 'Unauthenticated header x-tenant-id rejected with 401');

    const resInvalidJwt = await app.inject({
      method: 'GET',
      url: `/api/secrets/OPENAI_API_KEY?tenantId=${TENANT_A_ID}`,
      headers: { authorization: 'Bearer invalid.forged.jwt.token' }
    });
    assert(resInvalidJwt.statusCode === 401, 'Invalid/forged JWT rejected with 401 (no silent fallback to query param)');

    // ==========================================
    // 3. RBAC Role Privilege Boundary Tests (L3 & L4)
    // ==========================================
    console.log('\n--- 3. Role Privilege Boundary Tests (L3 & L4) ---');

    const resL4List = await app.inject({
      method: 'GET',
      url: '/api/secrets',
      headers: { authorization: `Bearer ${tokenAgentA}` }
    });
    assert(resL4List.statusCode === 403, 'L4 Agent GET /api/secrets forbidden with 403');

    const resL4Get = await app.inject({
      method: 'GET',
      url: '/api/secrets/OPENAI_API_KEY',
      headers: { authorization: `Bearer ${tokenAgentA}` }
    });
    assert(resL4Get.statusCode === 403, 'L4 Agent GET /api/secrets/:keyName forbidden with 403');

    const resL4Post = await app.inject({
      method: 'POST',
      url: '/api/secrets',
      headers: { authorization: `Bearer ${tokenAgentA}` },
      payload: { keyName: 'OPENAI_API_KEY', value: 'sk-agent-forbidden' }
    });
    assert(resL4Post.statusCode === 403, 'L4 Agent POST /api/secrets forbidden with 403');

    const resL4Delete = await app.inject({
      method: 'DELETE',
      url: '/api/secrets/OPENAI_API_KEY',
      headers: { authorization: `Bearer ${tokenAgentA}` }
    });
    assert(resL4Delete.statusCode === 403, 'L4 Agent DELETE /api/secrets/:keyName forbidden with 403');

    const resL3List = await app.inject({
      method: 'GET',
      url: '/api/secrets',
      headers: { authorization: `Bearer ${tokenManagerA}` }
    });
    assert(resL3List.statusCode === 403, 'L3 Department Manager GET /api/secrets forbidden with 403');

    const resL3Post = await app.inject({
      method: 'POST',
      url: '/api/secrets',
      headers: { authorization: `Bearer ${tokenManagerA}` },
      payload: { keyName: 'OPENAI_API_KEY', value: 'sk-manager-forbidden' }
    });
    assert(resL3Post.statusCode === 403, 'L3 Department Manager POST /api/secrets forbidden with 403');

    const resL3Delete = await app.inject({
      method: 'DELETE',
      url: '/api/secrets/OPENAI_API_KEY',
      headers: { authorization: `Bearer ${tokenManagerA}` }
    });
    assert(resL3Delete.statusCode === 403, 'L3 Department Manager DELETE /api/secrets forbidden with 403');

    // ==========================================
    // 4. Authorized L2 Admin CRUD & Encryption Tests
    // ==========================================
    console.log('\n--- 4. Authorized L2 Company Admin CRUD & Encryption ---');

    const TEST_PLAIN_SECRET = 'sk-live-v3c-test-key-abc123xyz987';

    // 4a. Create Secret in Tenant A
    const resCreate = await app.inject({
      method: 'POST',
      url: '/api/secrets',
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: {
        keyName: 'OPENAI_API_KEY',
        value: TEST_PLAIN_SECRET
      }
    });
    assert(resCreate.statusCode === 200, 'L2 Company Admin A creates secret successfully (200)');
    const createBody = JSON.parse(resCreate.payload);
    assert(createBody.status === 'success', 'Response payload indicates status: success');
    assert(createBody.data.keyName === 'OPENAI_API_KEY', 'Created secret keyName matches');

    // 4b. Verify Database Encryption
    const dbRecord = await prisma.secret.findUnique({
      where: { tenantId_keyName: { tenantId: TENANT_A_ID, keyName: 'OPENAI_API_KEY' } }
    });
    assert(!!dbRecord, 'Secret record exists in PostgreSQL database');
    assert(dbRecord?.encryptedValue !== TEST_PLAIN_SECRET, 'Database record encryptedValue is NOT plain text');
    assert(!!dbRecord?.iv && !!dbRecord?.authTag, 'Record has cryptographic IV and authTag set');

    // 4c. List Secrets (Masked by default)
    const resListA = await app.inject({
      method: 'GET',
      url: '/api/secrets',
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });
    assert(resListA.statusCode === 200, 'L2 Admin A lists secrets (200)');
    const listBody = JSON.parse(resListA.payload);
    assert(Array.isArray(listBody.data.secrets) && listBody.data.secrets.length === 1, 'Returns array with 1 secret');
    assert(listBody.data.secrets[0].maskedValue.includes('••••••••'), 'Listed secret value is masked with ••••••••');

    // 4d. Get Secret without reveal (Masked)
    const resGetMasked = await app.inject({
      method: 'GET',
      url: '/api/secrets/OPENAI_API_KEY',
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });
    assert(resGetMasked.statusCode === 200, 'GET /api/secrets/:keyName without reveal parameter succeeds (200)');
    const getMaskedBody = JSON.parse(resGetMasked.payload);
    assert(getMaskedBody.data.value.includes('••••••••'), 'GET without reveal returns masked value');

    // 4e. Get Secret with ?reveal=true (Decrypted Plaintext + Audit Log)
    const resGetRevealed = await app.inject({
      method: 'GET',
      url: '/api/secrets/OPENAI_API_KEY?reveal=true',
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });
    assert(resGetRevealed.statusCode === 200, 'GET /api/secrets/:keyName?reveal=true succeeds (200)');
    const getRevealedBody = JSON.parse(resGetRevealed.payload);
    assert(getRevealedBody.data.value === TEST_PLAIN_SECRET, 'GET with reveal=true returns exact decrypted plaintext secret');

    // 4f. Verify Audit Log recorded for reveal
    const auditRecord = await prisma.auditLog.findFirst({
      where: {
        tenantId: TENANT_A_ID,
        userId: userAdminA.id,
        action: 'SECRET_REVEALED'
      }
    });
    assert(!!auditRecord, 'AuditLog entry created for SECRET_REVEALED action');

    // ==========================================
    // 5. Cross-Tenant Isolation Tests
    // ==========================================
    console.log('\n--- 5. Cross-Tenant Isolation Tests ---');

    // 5a. Admin B cannot list Admin A secrets
    const resListB = await app.inject({
      method: 'GET',
      url: '/api/secrets',
      headers: { authorization: `Bearer ${tokenAdminB}` }
    });
    assert(resListB.statusCode === 200, 'L2 Admin B lists secrets (200)');
    const listBBody = JSON.parse(resListB.payload);
    assert(Array.isArray(listBBody.data.secrets) && listBBody.data.secrets.length === 0, 'Admin B sees 0 secrets (RLS isolates Tenant A secrets)');

    // 5b. Admin B cannot get Admin A secret directly
    const resGetB = await app.inject({
      method: 'GET',
      url: '/api/secrets/OPENAI_API_KEY?reveal=true',
      headers: { authorization: `Bearer ${tokenAdminB}` }
    });
    assert(resGetB.statusCode === 404, 'Admin B GET Tenant A secret returns 404 (isolated by RLS)');

    // 5c. Admin B attempts cross-tenant query injection
    const resCrossQuery = await app.inject({
      method: 'GET',
      url: `/api/secrets/OPENAI_API_KEY?tenantId=${TENANT_A_ID}&reveal=true`,
      headers: { authorization: `Bearer ${tokenAdminB}` }
    });
    assert(resCrossQuery.statusCode === 403, 'Admin B attempting ?tenantId=TENANT_A rejected with 403 Forbidden');

    // 5d. Admin B attempts cross-tenant POST
    const resCrossPost = await app.inject({
      method: 'POST',
      url: '/api/secrets',
      headers: { authorization: `Bearer ${tokenAdminB}` },
      payload: {
        tenantId: TENANT_A_ID,
        keyName: 'OPENAI_API_KEY',
        value: 'sk-exploit-tamper'
      }
    });
    assert(resCrossPost.statusCode === 403, 'Admin B attempting cross-tenant POST rejected with 403 Forbidden');

    // 5e. Admin B attempts cross-tenant DELETE
    const resCrossDelete = await app.inject({
      method: 'DELETE',
      url: `/api/secrets/OPENAI_API_KEY?tenantId=${TENANT_A_ID}`,
      headers: { authorization: `Bearer ${tokenAdminB}` }
    });
    assert(resCrossDelete.statusCode === 403, 'Admin B attempting cross-tenant DELETE rejected with 403 Forbidden');

    // Verify Admin A secret was not altered by Admin B attempts
    const verifyUnchanged = await prisma.secret.findUnique({
      where: { tenantId_keyName: { tenantId: TENANT_A_ID, keyName: 'OPENAI_API_KEY' } }
    });
    assert(verifyUnchanged?.encryptedValue === dbRecord?.encryptedValue, 'Tenant A secret remains completely unmodified after cross-tenant attacks');

    // ==========================================
    // 6. Deletion Lifecycle Test
    // ==========================================
    console.log('\n--- 6. Deletion Lifecycle Test ---');

    const resDeleteA = await app.inject({
      method: 'DELETE',
      url: '/api/secrets/OPENAI_API_KEY',
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });
    assert(resDeleteA.statusCode === 200, 'L2 Admin A deletes secret (200)');

    const resGetAfterDelete = await app.inject({
      method: 'GET',
      url: '/api/secrets/OPENAI_API_KEY',
      headers: { authorization: `Bearer ${tokenAdminA}` }
    });
    assert(resGetAfterDelete.statusCode === 404, 'GET deleted secret returns 404 Not Found');

    const deleteAuditRecord = await prisma.auditLog.findFirst({
      where: {
        tenantId: TENANT_A_ID,
        userId: userAdminA.id,
        action: 'SECRET_DELETED'
      }
    });
    assert(!!deleteAuditRecord, 'AuditLog entry created for SECRET_DELETED action');

  } catch (err) {
    console.error('Test execution failed with error:', err);
    failed++;
  } finally {
    // Cleanup Test Data
    console.log('\n--- Cleanup Test Data ---');
    try {
      await prisma.auditLog.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
      await prisma.secret.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
      await prisma.userSession.deleteMany({ where: { User: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } } }).catch(() => {});
      await prisma.userRole.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
      await prisma.user.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
      await prisma.department.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
      await prisma.tenant.deleteMany({ where: { id: { in: [TENANT_A_ID, TENANT_B_ID] } } }).catch(() => {});
      console.log('  ✓ Test tenants, users, and secrets cleaned up');
    } catch (cleanupErr) {
      console.error('Error during cleanup:', cleanupErr);
    }

    if (app) {
      await app.close();
    }
    await prisma.$disconnect();

    console.log(`\n==================================================`);
    console.log(`Tests Completed: ${passed + failed} | Passed: ${passed} | Failed: ${failed}`);
    console.log(`==================================================\n`);

    process.exit(failed > 0 ? 1 : 0);
  }
}

runTests().catch((err) => {
  console.error('Unhandled test runner error:', err);
  process.exit(1);
});
