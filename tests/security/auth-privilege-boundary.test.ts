import dotenv from 'dotenv';
import path from 'path';

// Load environment from backend root
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

import { prismaAuth } from '../../src/lib/prisma';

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

async function runDirectSqlNegativeTests() {
  console.log('\n=== RUNNING TASK 03I DIRECT SQL PRIVILEGE BOUNDARY TESTS (v3c_auth) ===\n');

  // Verify connection identity
  const [identity]: any[] = await prismaAuth.$queryRawUnsafe(`
    SELECT CURRENT_USER, SESSION_USER, (SELECT rolsuper FROM pg_roles WHERE rolname = CURRENT_USER) AS is_superuser;
  `);

  assert(
    identity.session_user === 'v3c_auth' && identity.is_superuser === false,
    'Identity Check: Connection is authenticated as v3c_auth with is_superuser=false',
    `session_user=${identity.session_user}, is_super=${identity.is_superuser}`
  );

  // Group 1: Business Table Access Rejection (SQLSTATE 42501)
  const forbiddenTables = [
    'Conversation',
    'Lead',
    'WidgetConfig',
    'Secret',
    'Document',
    'AdminProfile',
    'Integration',
    'TenantLimit',
  ];

  for (const table of forbiddenTables) {
    let denied = false;
    let sqlState = '';
    try {
      await prismaAuth.$queryRawUnsafe(`SELECT * FROM "${table}" LIMIT 1;`);
    } catch (err: any) {
      if (err.message && (err.message.includes('42501') || err.message.includes('permission denied'))) {
        denied = true;
        sqlState = '42501';
      }
    }
    assert(denied, `Table Privilege Check: v3c_auth denied direct access to "${table}" (SQLSTATE ${sqlState || 'DENIED'})`);
  }

  // Group 2: Protected User Column Modification Rejection (SQLSTATE 42501)
  const forbiddenUserUpdates = [
    { name: 'role', sql: `UPDATE "User" SET role = 'super_admin' WHERE id = 1;` },
    { name: 'status', sql: `UPDATE "User" SET status = 'active' WHERE id = 1;` },
    { name: 'tenantId', sql: `UPDATE "User" SET "tenantId" = '00000000-0000-0000-0000-000000000000' WHERE id = 1;` },
    { name: 'email', sql: `UPDATE "User" SET email = 'attacker@exploit.com' WHERE id = 1;` },
    { name: 'departmentId', sql: `UPDATE "User" SET "departmentId" = 'dept-001' WHERE id = 1;` },
  ];

  for (const item of forbiddenUserUpdates) {
    let denied = false;
    try {
      await prismaAuth.$executeRawUnsafe(item.sql);
    } catch (err: any) {
      if (err.message && (err.message.includes('42501') || err.message.includes('permission denied'))) {
        denied = true;
      }
    }
    assert(denied, `Column Privilege Check: v3c_auth denied modification of User.${item.name} (SQLSTATE 42501)`);
  }

  // Group 3: Append-Only Audit Log Invariant (Zero UPDATE, DELETE, or TRUNCATE)
  {
    let deleteDenied = false;
    try {
      await prismaAuth.$executeRawUnsafe(`DELETE FROM "AuditLog" WHERE action = 'TEST';`);
    } catch (err: any) {
      if (err.message && (err.message.includes('42501') || err.message.includes('permission denied'))) {
        deleteDenied = true;
      }
    }
    assert(deleteDenied, 'AuditLog Append-Only: DELETE privilege denied on AuditLog (SQLSTATE 42501)');

    let updateDenied = false;
    try {
      await prismaAuth.$executeRawUnsafe(`UPDATE "AuditLog" SET action = 'TAMPERED';`);
    } catch (err: any) {
      if (err.message && (err.message.includes('42501') || err.message.includes('permission denied'))) {
        updateDenied = true;
      }
    }
    assert(updateDenied, 'AuditLog Append-Only: UPDATE privilege denied on AuditLog (SQLSTATE 42501)');

    let truncateDenied = false;
    try {
      await prismaAuth.$executeRawUnsafe(`TRUNCATE "AuditLog";`);
    } catch (err: any) {
      if (err.message && (err.message.includes('42501') || err.message.includes('permission denied'))) {
        truncateDenied = true;
      }
    }
    assert(truncateDenied, 'AuditLog Append-Only: TRUNCATE privilege denied on AuditLog (SQLSTATE 42501)');
  }

  // Group 4: Administrative Privilege Escalation Rejection
  {
    let setRoleAdminDenied = false;
    try {
      await prismaAuth.$executeRawUnsafe(`SET ROLE v3c_admin;`);
    } catch (err: any) {
      if (err.message && (err.message.includes('42501') || err.message.includes('permission denied'))) {
        setRoleAdminDenied = true;
      }
    }
    assert(setRoleAdminDenied, 'Privilege Escalation: SET ROLE v3c_admin rejected (SQLSTATE 42501)');

    let setRolePostgresDenied = false;
    try {
      await prismaAuth.$executeRawUnsafe(`SET ROLE postgres;`);
    } catch (err: any) {
      if (err.message && (err.message.includes('42501') || err.message.includes('permission denied'))) {
        setRolePostgresDenied = true;
      }
    }
    assert(setRolePostgresDenied, 'Privilege Escalation: SET ROLE postgres rejected (SQLSTATE 42501)');
  }

  // Group 5: Legitimate Allowed Authentication Operations Verification
  {
    const users = await prismaAuth.user.findMany({ take: 1, select: { id: true, email: true } });
    assert(Array.isArray(users), 'Legitimate Query: v3c_auth can query User (id, email) for authentication');

    const sessions = await prismaAuth.userSession.findMany({ take: 1 });
    assert(Array.isArray(sessions), 'Legitimate Query: v3c_auth can query UserSession');

    const roles = await prismaAuth.role.findMany({ take: 1 });
    assert(Array.isArray(roles), 'Legitimate Query: v3c_auth can query Role');

    const permissions = await prismaAuth.permission.findMany({ take: 1 });
    assert(Array.isArray(permissions), 'Legitimate Query: v3c_auth can query Permission');

    const refreshTokens = await prismaAuth.refreshToken.findMany({ take: 1 });
    assert(Array.isArray(refreshTokens), 'Legitimate Query: v3c_auth can query RefreshToken');
  }

  console.log(`\n========================================`);
  console.log(`DIRECT SQL PRIVILEGE TESTS: ${passed} PASSED, ${failed} FAILED`);
  console.log(`========================================\n`);

  await prismaAuth.$disconnect();
  process.exit(failed > 0 ? 1 : 0);
}

runDirectSqlNegativeTests().catch((err) => {
  console.error('Fatal test execution error:', err);
  process.exit(1);
});
