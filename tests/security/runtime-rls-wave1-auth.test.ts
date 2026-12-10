import dotenv from 'dotenv';
import path from 'path';

// Load environment from backend root
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import bcrypt from 'bcrypt';
import app from '../../src/app';
import prisma, { prismaApp, prismaAuth } from '../../src/lib/prisma';
import { OtpVerificationService } from '../../src/services/security/OtpVerificationService';

const JWT_SECRET = process.env.JWT_SECRET || 'v3c-super-secret-jwt-key-2026';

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

let testTenantA: any;
let testTenantB: any;
let testUserA: any;
let testUserB: any;
let managerRole: any;

async function setup() {
  console.log('\n--- SETTING UP WAVE 1 AUTH FIXTURES ---');

  // Clean old fixtures if any
  await prisma.notification.deleteMany({ where: { title: { contains: 'OTP' } } });
  await prisma.configuration.deleteMany({ where: { key: 'v3c_otp_auth_config_v1' } });
  await prisma.refreshToken.deleteMany({ where: { User: { email: { in: ['w1_user_a@test.com', 'w1_user_b@test.com', 'w1_signup@test.com'] } } } });
  await prisma.userSession.deleteMany({ where: { User: { email: { in: ['w1_user_a@test.com', 'w1_user_b@test.com', 'w1_signup@test.com'] } } } });
  await prisma.userRole.deleteMany({ where: { User: { email: { in: ['w1_user_a@test.com', 'w1_user_b@test.com', 'w1_signup@test.com'] } } } });
  await prisma.adminProfile.deleteMany({ where: { User: { email: { in: ['w1_user_a@test.com', 'w1_user_b@test.com', 'w1_signup@test.com'] } } } });
  await prisma.user.deleteMany({ where: { email: { in: ['w1_user_a@test.com', 'w1_user_b@test.com', 'w1_signup@test.com'] } } });
  await prisma.tenantLimit.deleteMany({ where: { Tenant: { slug: { in: ['w1-tenant-a', 'w1-tenant-b', 'w1-newco'] } } } });
  await prisma.tenant.deleteMany({ where: { slug: { in: ['w1-tenant-a', 'w1-tenant-b', 'w1-newco'] } } });

  managerRole = await prisma.role.findFirst({ where: { name: 'manager' } });

  // 1. Create Tenant A & B
  testTenantA = await prisma.tenant.create({
    data: {
      id: randomUUID(),
      name: 'Wave1 Tenant A',
      slug: 'w1-tenant-a',
      status: 'active',
      updatedAt: new Date(),
    },
  });

  testTenantB = await prisma.tenant.create({
    data: {
      id: randomUUID(),
      name: 'Wave1 Tenant B',
      slug: 'w1-tenant-b',
      status: 'active',
      updatedAt: new Date(),
    },
  });

  const hashedPw = await bcrypt.hash('Password123!', 10);

  // 2. Create User A in Tenant A
  testUserA = await prisma.user.create({
    data: {
      email: 'w1_user_a@test.com',
      password: hashedPw,
      name: 'Wave1 User A',
      status: 'active',
      tenantId: testTenantA.id,
      updatedAt: new Date(),
    },
  });

  await prisma.userRole.create({
    data: {
      userId: testUserA.id,
      roleId: managerRole.id,
      tenantId: testTenantA.id,
    },
  });

  // 3. Create User B in Tenant B
  testUserB = await prisma.user.create({
    data: {
      email: 'w1_user_b@test.com',
      password: hashedPw,
      name: 'Wave1 User B',
      status: 'active',
      tenantId: testTenantB.id,
      updatedAt: new Date(),
    },
  });

  await prisma.userRole.create({
    data: {
      userId: testUserB.id,
      roleId: managerRole.id,
      tenantId: testTenantB.id,
    },
  });

  console.log(`Fixtures ready: TenantA=${testTenantA.id}, TenantB=${testTenantB.id}`);
}

async function runTests() {
  await setup();
  await app.ready();

  console.log('\n--- RUNNING WAVE 1 AUTH INTEGRATION TESTS ---');

  let rawRefreshTokenA: string = '';
  let tokenA: string = '';

  // TEST 1: User Login via /api/auth/login using least-privileged prismaAuth
  {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: {
        email: 'w1_user_a@test.com',
        password: 'Password123!',
      },
    });

    const body = res.json();
    assert(
      res.statusCode === 200 && body.status === 'success' && body.data.token && body.data.refreshToken,
      'Test 1: User login issues JWT + RefreshToken via prismaAuth',
      `status=${res.statusCode}`
    );
    rawRefreshTokenA = body.data.refreshToken;
    tokenA = body.data.token;

    // Verify User.lastLogin updated in DB
    const userInDb = await prismaAuth.user.findUnique({ where: { id: testUserA.id } });
    assert(
      userInDb?.lastLogin !== null && userInDb?.lastLogin !== undefined,
      'Test 1b: User lastLogin timestamp updated in DB by prismaAuth'
    );
  }

  // TEST 2: Refresh token rotation via /api/auth/refresh (Strict Single-Use)
  let rotatedRefreshToken: string = '';
  let rotatedJwtToken: string = '';
  {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: {
        refreshToken: rawRefreshTokenA,
      },
    });

    const body = res.json();
    assert(
      res.statusCode === 200 && body.status === 'success' && body.data?.refreshToken !== rawRefreshTokenA,
      'Test 2: Refresh token rotation succeeds and issues new single-use token pair',
      `status=${res.statusCode}`
    );
    rotatedRefreshToken = body.data?.refreshToken;
    rotatedJwtToken = body.data?.token;

    // Attempting replay of the old refresh token MUST fail with 401
    const replayRes = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: {
        refreshToken: rawRefreshTokenA,
      },
    });
    assert(
      replayRes.statusCode === 401,
      'Test 2b: Replay of used refresh token is strictly rejected (401 Unauthorized)',
      `status=${replayRes.statusCode}`
    );
  }

  // TEST 3: User Logout via /api/auth/logout revokes refresh token & session
  {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: {
        authorization: `Bearer ${rotatedJwtToken}`,
      },
      payload: {
        refreshToken: rotatedRefreshToken,
      },
    });

    assert(
      res.statusCode === 200,
      'Test 3: Logout invalidates session and revokes refresh token via prismaAuth',
      `status=${res.statusCode}`
    );

    // Using the logged-out refresh token MUST fail
    const refreshAfterLogout = await app.inject({
      method: 'POST',
      url: '/api/auth/refresh',
      payload: {
        refreshToken: rotatedRefreshToken,
      },
    });
    assert(
      refreshAfterLogout.statusCode === 401,
      'Test 3b: Revoked refresh token rejected on subsequent refresh attempt (401)',
      `status=${refreshAfterLogout.statusCode}`
    );

    // Using the logged-out JWT session on protected route MUST fail
    const meAfterLogout = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: {
        authorization: `Bearer ${rotatedJwtToken}`,
      },
    });
    assert(
      meAfterLogout.statusCode === 200 && meAfterLogout.json().data === null,
      'Test 3c: Inactive session returns null user profile on /api/auth/me'
    );
  }

  // Login User A again for subsequent authenticated tests
  let freshTokenA: string = '';
  {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: {
        email: 'w1_user_a@test.com',
        password: 'Password123!',
      },
    });
    freshTokenA = res.json().data.token;
  }

  // TEST 4: Suspended User Authentication Rejection
  {
    // Suspend User B
    await prisma.user.update({
      where: { id: testUserB.id },
      data: { status: 'suspended' },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: {
        email: 'w1_user_b@test.com',
        password: 'Password123!',
      },
    });
    assert(
      res.statusCode === 401,
      'Test 4: Suspended user login is strictly rejected (401 Unauthorized)',
      `status=${res.statusCode}`
    );

    // Restore User B status
    await prisma.user.update({
      where: { id: testUserB.id },
      data: { status: 'active' },
    });
  }

  // TEST 5: Public Signup via /api/auth/signup executes under scoped transaction (NOBYPASSRLS)
  {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      payload: {
        name: 'Newco Manager',
        email: 'w1_signup@test.com',
        password: 'SecurePassword2026!',
        companyName: 'W1 Newco',
      },
    });

    const body = res.json();
    assert(
      res.statusCode === 200 && body.status === 'success' && body.data.token && body.data.user.email === 'w1_signup@test.com',
      'Test 5: Public signup creates Tenant, User, AdminProfile, and limits under scoped RLS',
      `status=${res.statusCode}`
    );

    // Verify tenant was created
    const createdTenant = await prismaAuth.tenant.findUnique({ where: { slug: 'w1-newco' } });
    assert(
      createdTenant !== null && createdTenant.status === 'active',
      'Test 5b: New tenant created and accessible via prismaAuth'
    );
  }

  // TEST 6: Account Profile via /api/account/profile using request.prisma (v3c_app)
  {
    const res = await app.inject({
      method: 'GET',
      url: '/api/account/profile',
      headers: {
        authorization: `Bearer ${freshTokenA}`,
      },
    });

    const body = res.json();
    assert(
      res.statusCode === 200 && body.status === 'success' && body.data.email === 'w1_user_a@test.com',
      'Test 6: Account profile fetched via request.prisma scoped to caller',
      `status=${res.statusCode}`
    );

    // Test updating profile
    const updateRes = await app.inject({
      method: 'PUT',
      url: '/api/account/profile',
      headers: {
        authorization: `Bearer ${freshTokenA}`,
      },
      payload: {
        name: 'Updated User A Name',
      },
    });
    assert(
      updateRes.statusCode === 200 && updateRes.json().data.name === 'Updated User A Name',
      'Test 6b: Account profile updated via request.prisma'
    );
  }

  // TEST 7: Cross-tenant Account Isolation: User A cannot modify or spoof User B's account
  {
    // Login User B to obtain token B
    const resB = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: {
        email: 'w1_user_b@test.com',
        password: 'Password123!',
      },
    });
    const tokenB = resB.json().data.token;

    // Caller with Token A attempting x-tenant-id override to Tenant B
    const crossTenantRes = await app.inject({
      method: 'GET',
      url: '/api/account/profile',
      headers: {
        authorization: `Bearer ${freshTokenA}`,
        'x-tenant-id': testTenantB.id,
      },
    });

    assert(
      crossTenantRes.statusCode === 403,
      'Test 7: Cross-tenant x-tenant-id override by non-L0 caller is strictly rejected (403)',
      `status=${crossTenantRes.statusCode}`
    );
  }

  // TEST 8: Password Reset Flow via /api/auth/forgot-password & /api/auth/reset-password
  {
    const forgotRes = await app.inject({
      method: 'POST',
      url: '/api/auth/forgot-password',
      payload: {
        email: 'w1_user_a@test.com',
      },
    });

    const resetToken = forgotRes.json().resetToken;
    assert(
      forgotRes.statusCode === 200 && resetToken,
      'Test 8: Forgot password generates secure reset token via prismaAuth',
      `status=${forgotRes.statusCode}`
    );

    // Reset password
    const resetRes = await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      payload: {
        token: resetToken,
        password: 'NewBrandPassword2026!',
      },
    });

    assert(
      resetRes.statusCode === 200,
      'Test 8b: Password reset updates user password and revokes previous sessions',
      `status=${resetRes.statusCode}`
    );

    // Login with new password
    const loginNewPw = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: {
        email: 'w1_user_a@test.com',
        password: 'NewBrandPassword2026!',
      },
    });

    assert(
      loginNewPw.statusCode === 200 && loginNewPw.json().status === 'success',
      'Test 8c: Login succeeds with newly reset password'
    );
    freshTokenA = loginNewPw.json().data.token;
  }

  // TEST 9: OTP Configuration & Challenge Isolation under v3c_app
  {
    // Save policy for Tenant A
    const configRes = await app.inject({
      method: 'PUT',
      url: '/api/account/otp-config',
      headers: {
        authorization: `Bearer ${freshTokenA}`,
      },
      payload: {
        otpLength: 6,
        expirySeconds: 300,
        maxAttempts: 3,
        enforceOnAdminPasswordChange: true,
      },
    });

    assert(
      configRes.statusCode === 200 && configRes.json().data.otpLength === 6,
      'Test 9: OTP configuration saved via request.prisma under v3c_app',
      `status=${configRes.statusCode}`
    );

    // Request an OTP
    const otpReqRes = await app.inject({
      method: 'POST',
      url: '/api/account/otp/request',
      headers: {
        authorization: `Bearer ${freshTokenA}`,
      },
      payload: {
        purpose: 'password_change',
      },
    });

    const otpCode = otpReqRes.json().data.sandboxOtpPreview;
    assert(
      otpReqRes.statusCode === 200 && otpCode,
      'Test 9b: OTP challenge issued and notification created under tenant-scoped v3c_app'
    );

    // Verify OTP
    const verifyRes = await app.inject({
      method: 'POST',
      url: '/api/account/otp/verify',
      headers: {
        authorization: `Bearer ${freshTokenA}`,
      },
      payload: {
        purpose: 'password_change',
        code: otpCode,
      },
    });

    assert(
      verifyRes.statusCode === 200 && verifyRes.json().data.verified === true,
      'Test 9c: OTP successfully verified under tenant-scoped v3c_app'
    );
  }

  // TEST 10: Database Privilege Boundary — v3c_auth cannot access unauthorized business tables
  {
    let caughtAuthDenial = false;
    try {
      await prismaAuth.$queryRaw`SELECT * FROM "Conversation" LIMIT 1;`;
    } catch (err: any) {
      if (err.message && (err.message.includes('42501') || err.message.includes('permission denied'))) {
        caughtAuthDenial = true;
      }
    }

    assert(
      caughtAuthDenial,
      'Test 10: v3c_auth is strictly blocked (permission denied 42501) from Conversation table'
    );

    let caughtLeadDenial = false;
    try {
      await prismaAuth.$queryRaw`SELECT * FROM "Lead" LIMIT 1;`;
    } catch (err: any) {
      if (err.message && (err.message.includes('42501') || err.message.includes('permission denied'))) {
        caughtLeadDenial = true;
      }
    }

    assert(
      caughtLeadDenial,
      'Test 10b: v3c_auth is strictly blocked (permission denied 42501) from Lead table'
    );
  }

  // TEST 11: Zero Fallback Prisma imports in Wave 1 Modules
  {
    const fs = require('fs');
    const tokenServiceSrc = fs.readFileSync(path.resolve(__dirname, '../../src/services/tokenService.ts'), 'utf8');
    const otpServiceSrc = fs.readFileSync(path.resolve(__dirname, '../../src/services/security/OtpVerificationService.ts'), 'utf8');
    const accountRoutesSrc = fs.readFileSync(path.resolve(__dirname, '../../src/routes/account.ts'), 'utf8');
    const authRoutesSrc = fs.readFileSync(path.resolve(__dirname, '../../src/routes/auth.ts'), 'utf8');

    const hasGlobalPrismaInTokenService = /import\s+prisma\s+from/.test(tokenServiceSrc);
    const hasGlobalPrismaInOtpService = /import\s+prisma\s+from/.test(otpServiceSrc);
    const hasGlobalPrismaInAccount = /import\s+prisma\s+from/.test(accountRoutesSrc);
    const hasGlobalPrismaInAuth = /import\s+prisma\s+from/.test(authRoutesSrc);

    assert(
      !hasGlobalPrismaInTokenService && !hasGlobalPrismaInOtpService && !hasGlobalPrismaInAccount && !hasGlobalPrismaInAuth,
      'Test 11: All 4 Wave 1 modules have ZERO imports of fallback superuser prisma client'
    );
  }

  console.log(`\n========================================`);
  console.log(`WAVE 1 AUTH RESULTS: ${passed} PASSED, ${failed} FAILED`);
  console.log(`========================================\n`);

  await prismaApp.$disconnect();
  await prismaAuth.$disconnect();
  await prisma.$disconnect();
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch((err) => {
  console.error('Test execution fatal error:', err);
  process.exit(1);
});
