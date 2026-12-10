import dotenv from 'dotenv';
import path from 'path';

// Load environment from backend root
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import WebSocket from 'ws';
import prisma from '../../src/lib/prisma';
import app from '../../src/app';

const JWT_SECRET = process.env.JWT_SECRET || 'v3c-super-secret-jwt-key-2026';

let tenantA: any;
let tenantB: any;
let userA: any;
let userB: any;
let sessionA: any;
let sessionB: any;
let tokenA: string;
let tokenB: string;
let agentB: any;
let serverPort: number;

async function setup() {
  console.log('\n--- SETTING UP SECURITY TEST FIXTURES ---');

  // 1. Clean up previous test artifacts if any
  await prisma.agent.deleteMany({ where: { name: { in: ['SEC_TEST_AGENT_A', 'SEC_TEST_AGENT_B'] } } });
  await prisma.userSession.deleteMany({ where: { User: { email: { in: ['sec_user_a@test.com', 'sec_user_b@test.com'] } } } });
  await prisma.userRole.deleteMany({ where: { User: { email: { in: ['sec_user_a@test.com', 'sec_user_b@test.com'] } } } });
  await prisma.user.deleteMany({ where: { email: { in: ['sec_user_a@test.com', 'sec_user_b@test.com'] } } });
  await prisma.tenantLimit.deleteMany({ where: { Tenant: { slug: { in: ['sec-test-tenant-a', 'sec-test-tenant-b'] } } } });
  await prisma.tenant.deleteMany({ where: { slug: { in: ['sec-test-tenant-a', 'sec-test-tenant-b'] } } });

  // 2. Create Tenant A & B
  tenantA = await prisma.tenant.create({
    data: {
      id: randomUUID(),
      name: 'Security Test Tenant A',
      slug: 'sec-test-tenant-a',
      status: 'active',
      updatedAt: new Date()
    }
  });

  tenantB = await prisma.tenant.create({
    data: {
      id: randomUUID(),
      name: 'Security Test Tenant B',
      slug: 'sec-test-tenant-b',
      status: 'active',
      updatedAt: new Date()
    }
  });

  // 3. Create Users
  userA = await prisma.user.create({
    data: {
      name: 'Security User A',
      email: 'sec_user_a@test.com',
      password: 'hashedpassword123',
      role: 'manager',
      status: 'active',
      tenantId: tenantA.id,
      updatedAt: new Date()
    }
  });

  userB = await prisma.user.create({
    data: {
      name: 'Security User B',
      email: 'sec_user_b@test.com',
      password: 'hashedpassword123',
      role: 'manager',
      status: 'active',
      tenantId: tenantB.id,
      updatedAt: new Date()
    }
  });

  // 4. Generate Tokens
  const payloadA = {
    userId: userA.id,
    id: userA.id,
    email: userA.email,
    tenantId: tenantA.id,
    role: 'manager',
    roleLevel: 'L2_COMPANY',
    permissions: ['all']
  };
  tokenA = jwt.sign(payloadA, JWT_SECRET, { expiresIn: '1h' });

  const payloadB = {
    userId: userB.id,
    id: userB.id,
    email: userB.email,
    tenantId: tenantB.id,
    role: 'manager',
    roleLevel: 'L2_COMPANY',
    permissions: ['all']
  };
  tokenB = jwt.sign(payloadB, JWT_SECRET, { expiresIn: '1h' });

  // 5. Create Active Sessions in DB
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
  sessionA = await prisma.userSession.create({
    data: {
      id: randomUUID(),
      userId: userA.id,
      token: tokenA,
      isActive: true,
      expiresAt,
      ipAddress: '127.0.0.1',
      userAgent: 'Security-Test-Runner'
    }
  });

  sessionB = await prisma.userSession.create({
    data: {
      id: randomUUID(),
      userId: userB.id,
      token: tokenB,
      isActive: true,
      expiresAt,
      ipAddress: '127.0.0.1',
      userAgent: 'Security-Test-Runner'
    }
  });

  // 6. Create Agent for Tenant B
  agentB = await prisma.agent.create({
    data: {
      id: randomUUID(),
      name: 'SEC_TEST_AGENT_B',
      tenantId: tenantB.id,
      type: 'support',
      systemPrompt: 'You are support agent for Tenant B',
      isActive: true,
      updatedAt: new Date()
    }
  });

  console.log(`[SETUP] Fixtures initialized.`);
  console.log(` - Tenant A: ${tenantA.id} (${userA.email})`);
  console.log(` - Tenant B: ${tenantB.id} (${userB.email})`);
  console.log(` - Tenant B Agent: ${agentB.id}`);
}

async function teardown() {
  console.log('\n--- CLEANING UP TEST FIXTURES ---');
  try {
    if (agentB?.id) await prisma.agent.deleteMany({ where: { id: agentB.id } });
    if (sessionA?.id || sessionB?.id) {
      await prisma.userSession.deleteMany({
        where: { id: { in: [sessionA?.id, sessionB?.id].filter(Boolean) } }
      });
    }
    if (userA?.id || userB?.id) {
      await prisma.user.deleteMany({
        where: { id: { in: [userA?.id, userB?.id].filter(Boolean) } }
      });
    }
    if (tenantA?.id || tenantB?.id) {
      await prisma.tenant.deleteMany({
        where: { id: { in: [tenantA?.id, tenantB?.id].filter(Boolean) } }
      });
    }
    console.log('[TEARDOWN] Cleanup completed.');
  } catch (err: any) {
    console.warn('[TEARDOWN] Warning during cleanup:', err.message);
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

  // Bind app to ephemeral port for both inject and live WebSocket testing
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as any).port;
  const wsBaseUrl = `ws://127.0.0.1:${port}/api/inbox/ws`;

  console.log('\n========================================');
  console.log('1. TEST: Missing JWT -> 401 Unauthorized');
  console.log('========================================');
  {
    const r1 = await app.inject({ method: 'GET', url: '/api/dashboard/stats' });
    assert(r1.statusCode === 401, 'GET /api/dashboard/stats without JWT returns 401', `got ${r1.statusCode}`);

    const r2 = await app.inject({ method: 'GET', url: '/api/dashboard/agents' });
    assert(r2.statusCode === 401, 'GET /api/dashboard/agents without JWT returns 401', `got ${r2.statusCode}`);

    const r3 = await app.inject({ method: 'GET', url: '/api/dashboard/knowledge-bases' });
    assert(r3.statusCode === 401, 'GET /api/dashboard/knowledge-bases without JWT returns 401', `got ${r3.statusCode}`);

    const r4 = await app.inject({ method: 'GET', url: '/api/analytics/csat-and-gaps' });
    assert(r4.statusCode === 401, 'GET /api/analytics/csat-and-gaps without JWT returns 401', `got ${r4.statusCode}`);

    const r5 = await app.inject({ method: 'GET', url: '/api/analytics/export-report' });
    assert(r5.statusCode === 401, 'GET /api/analytics/export-report without JWT returns 401', `got ${r5.statusCode}`);

    const r6 = await app.inject({ method: 'POST', url: '/api/inbox/99999/takeover' });
    assert(r6.statusCode === 401, 'POST /api/inbox/:sessionId/takeover without JWT returns 401', `got ${r6.statusCode}`);
  }

  console.log('\n========================================');
  console.log('2. TEST: Invalid JWT -> 401 Unauthorized');
  console.log('========================================');
  {
    const r1 = await app.inject({
      method: 'GET',
      url: '/api/dashboard/agents',
      headers: { authorization: 'Bearer this.is.an.invalid.jwt.token' }
    });
    assert(r1.statusCode === 401, 'GET /api/dashboard/agents with invalid JWT returns 401', `got ${r1.statusCode}`);

    const r2 = await app.inject({
      method: 'GET',
      url: '/api/analytics/overview',
      headers: { authorization: 'Bearer completely_malformed_token' }
    });
    assert(r2.statusCode === 401, 'GET /api/analytics/overview with malformed JWT returns 401', `got ${r2.statusCode}`);
  }

  console.log('\n========================================');
  console.log('3. TEST: Expired JWT -> 401 Unauthorized');
  console.log('========================================');
  {
    const expiredToken = jwt.sign(
      { userId: userA.id, email: userA.email, tenantId: tenantA.id, role: 'manager', roleLevel: 'L2_COMPANY', permissions: ['all'] },
      JWT_SECRET,
      { expiresIn: '-1s' }
    );

    const r1 = await app.inject({
      method: 'GET',
      url: '/api/dashboard/stats',
      headers: { authorization: `Bearer ${expiredToken}` }
    });
    assert(r1.statusCode === 401, 'GET /api/dashboard/stats with expired JWT returns 401', `got ${r1.statusCode}`);
  }

  console.log('\n========================================');
  console.log('4. TEST: Valid JWT -> Authorized Access (200)');
  console.log('========================================');
  {
    const r1 = await app.inject({
      method: 'GET',
      url: '/api/dashboard/stats',
      headers: { authorization: `Bearer ${tokenA}` }
    });
    assert(r1.statusCode === 200, 'GET /api/dashboard/stats with valid JWT returns 200', `got ${r1.statusCode}`);

    const r2 = await app.inject({
      method: 'GET',
      url: '/api/dashboard/agents',
      headers: { authorization: `Bearer ${tokenA}` }
    });
    assert(r2.statusCode === 200, 'GET /api/dashboard/agents with valid JWT returns 200', `got ${r2.statusCode}`);

    const r3 = await app.inject({
      method: 'GET',
      url: '/api/analytics/csat-and-gaps',
      headers: { authorization: `Bearer ${tokenA}` }
    });
    assert(r3.statusCode === 200, 'GET /api/analytics/csat-and-gaps with valid JWT returns 200', `got ${r3.statusCode}`);
  }

  console.log('\n========================================');
  console.log('5. TEST: Tenant A attempting to read/modify Tenant B data -> Denied (403)');
  console.log('========================================');
  {
    // Tenant A tries to modify Tenant B's agent
    const r1 = await app.inject({
      method: 'PATCH',
      url: `/api/dashboard/agents/${agentB.id}`,
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { name: 'Hacked Agent Name' }
    });
    assert(r1.statusCode === 403, 'PATCH /api/dashboard/agents/:id of Tenant B by Tenant A returns 403 Forbidden', `got ${r1.statusCode}`);

    // Tenant A tries to delete Tenant B's agent
    const r2 = await app.inject({
      method: 'DELETE',
      url: `/api/dashboard/agents/${agentB.id}`,
      headers: { authorization: `Bearer ${tokenA}` }
    });
    assert(r2.statusCode === 403, 'DELETE /api/dashboard/agents/:id of Tenant B by Tenant A returns 403 Forbidden', `got ${r2.statusCode}`);

    // Tenant A tries to query analytics explicitly targeting Tenant B
    const r3 = await app.inject({
      method: 'GET',
      url: `/api/analytics/overview?tenantId=${tenantB.id}`,
      headers: { authorization: `Bearer ${tokenA}` }
    });
    assert(r3.statusCode === 403, 'GET /api/analytics/overview?tenantId=TenantB by Tenant A returns 403 Forbidden', `got ${r3.statusCode}`);
  }

  console.log('\n========================================');
  console.log('6. TEST: Spoofed x-tenant-id -> Denied (403)');
  console.log('========================================');
  {
    // Tenant A sends their valid JWT, but sets header x-tenant-id = Tenant B
    const r1 = await app.inject({
      method: 'GET',
      url: '/api/dashboard/stats',
      headers: {
        authorization: `Bearer ${tokenA}`,
        'x-tenant-id': tenantB.id
      }
    });
    assert(r1.statusCode === 403, 'GET /api/dashboard/stats with spoofed x-tenant-id returns 403 Forbidden', `got ${r1.statusCode}`);

    const r2 = await app.inject({
      method: 'GET',
      url: '/api/dashboard/agents',
      headers: {
        authorization: `Bearer ${tokenA}`,
        'x-tenant-id': tenantB.id
      }
    });
    assert(r2.statusCode === 403, 'GET /api/dashboard/agents with spoofed x-tenant-id returns 403 Forbidden', `got ${r2.statusCode}`);

    // Sending own tenantId in x-tenant-id is allowed
    const r3 = await app.inject({
      method: 'GET',
      url: '/api/dashboard/agents',
      headers: {
        authorization: `Bearer ${tokenA}`,
        'x-tenant-id': tenantA.id
      }
    });
    assert(r3.statusCode === 200, 'GET /api/dashboard/agents with matching x-tenant-id returns 200', `got ${r3.statusCode}`);
  }

  console.log('\n========================================');
  console.log('7. TEST: WebSocket Authentication & Tenant Isolation');
  console.log('========================================');
  {
    // 7.1 WebSocket without token -> rejected with 1008
    const wsNoTokenPromise = new Promise<number>((resolve) => {
      const ws = new WebSocket(wsBaseUrl);
      ws.on('close', (code) => resolve(code));
      ws.on('error', () => {});
      setTimeout(() => resolve(200), 1000);
    });
    const noTokenCode = await wsNoTokenPromise;
    assert(noTokenCode === 1008, 'WebSocket connection without token is closed with code 1008', `got code ${noTokenCode}`);

    // 7.2 WebSocket with invalid token -> rejected with 1008
    const wsInvalidTokenPromise = new Promise<number>((resolve) => {
      const ws = new WebSocket(`${wsBaseUrl}?token=invalid.token.value`);
      ws.on('close', (code) => resolve(code));
      ws.on('error', () => {});
      setTimeout(() => resolve(200), 1000);
    });
    const invalidTokenCode = await wsInvalidTokenPromise;
    assert(invalidTokenCode === 1008, 'WebSocket connection with invalid token is closed with code 1008', `got code ${invalidTokenCode}`);

    // 7.3 WebSocket with Token A but spoofing Tenant B -> rejected with 1008
    const wsSpoofedPromise = new Promise<number>((resolve) => {
      const ws = new WebSocket(`${wsBaseUrl}?token=${tokenA}&tenantId=${tenantB.id}`);
      ws.on('close', (code) => resolve(code));
      ws.on('error', () => {});
      setTimeout(() => resolve(200), 1000);
    });
    const spoofedCode = await wsSpoofedPromise;
    assert(spoofedCode === 1008, 'WebSocket connection with Token A targeting Tenant B is closed with code 1008', `got code ${spoofedCode}`);

    // 7.4 WebSocket with Token A for authorized Tenant A -> connection opened successfully and stays active
    const wsValidPromise = new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`${wsBaseUrl}?token=${tokenA}&tenantId=${tenantA.id}`);
      let opened = false;
      let closedPrematurely = false;

      ws.on('open', () => {
        opened = true;
      });
      ws.on('close', () => {
        closedPrematurely = true;
      });
      ws.on('error', () => {
        closedPrematurely = true;
      });

      setTimeout(() => {
        if (opened && !closedPrematurely) {
          ws.close();
          resolve(true);
        } else {
          resolve(false);
        }
      }, 500);
    });
    const validConnected = await wsValidPromise;
    assert(validConnected === true, 'WebSocket connection with valid Token A and matching Tenant A opens successfully');
  }

  console.log('\n========================================');
  console.log('8. TEST: Public Routes Preservation');
  console.log('========================================');
  {
    const r1 = await app.inject({ method: 'GET', url: '/health' });
    assert(r1.statusCode === 200, 'GET /health returns 200 OK without auth', `got ${r1.statusCode}`);

    const r2 = await app.inject({
      method: 'POST',
      url: '/api/auth/signup',
      payload: { name: 'Test User' } // missing fields
    });
    assert(r2.statusCode === 400, 'POST /api/auth/signup validation remains active (returns 400, not 401/403)', `got ${r2.statusCode}`);

    const r3 = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'nonexistent@example.com', password: 'wrong' }
    });
    assert(r3.statusCode === 401, 'POST /api/auth/login returns 401 for bad credentials (publicly accessible endpoint)', `got ${r3.statusCode}`);
  }

  console.log('\n========================================');
  console.log(`TOTAL TESTS: ${passed + failed} | PASSED: ${passed} | FAILED: ${failed}`);
  console.log('========================================\n');

  if (failed > 0) {
    throw new Error(`${failed} tests failed!`);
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
  console.error('[TEST RUNNER ERROR]', err);
  process.exit(1);
});
