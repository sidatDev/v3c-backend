/**
 * V3C P0 — Task 03Y: Emergency Billing API Authentication & Tenant Isolation Test Suite
 *
 * Verifies that src/routes/billing.ts strictly enforces:
 * 1. Zero unauthenticated access (mandatory protect middleware on all customer/admin routes)
 * 2. Elimination of resolveBillingTenantId and hardcoded fallback UUIDs
 * 3. Role enforcement (L4 Agent blocked with 403; L2 blocked from platform discounts/approvals with 403)
 * 4. Cross-tenant isolation (forged x-tenant-id header cannot switch tenant for L2/L4 callers)
 * 5. Webhook HMAC-SHA256 signature verification and metadata tenant validation
 * 6. Sandbox payment confirmation cannot be used without authenticated administrative credentials
 * 7. Zero global superuser prisma imports in src/routes/billing.ts (operates via request.prisma / prismaAuth)
 */

import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import fs from 'fs';
import path from 'path';
import app from '../../src/app';
import prisma from '../../src/lib/prisma';
import { XPayService } from '../../src/services/billing/XPayService';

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
  console.log('=== V3C P0 — Task 03Y: Billing API Emergency Hardening Test Suite ===\n');

  const TENANT_A_ID = `t-03y-a-${randomUUID()}`;
  const TENANT_B_ID = `t-03y-b-${randomUUID()}`;

  let userAdminA: any;
  let userAdminB: any;
  let userAgentA: any;
  let userSuperAdmin: any;

  let tokenAdminA: string;
  let tokenAdminB: string;
  let tokenAgentA: string;
  let tokenSuperAdmin: string;

  try {
    await app.ready();

    // ==========================================
    // 0. Static Code & Architecture Audits
    // ==========================================
    console.log('--- 0. Static Code & Architecture Audits ---');
    const billingPath = path.resolve(__dirname, '../../src/routes/billing.ts');
    const billingContent = fs.readFileSync(billingPath, 'utf8');

    assert(
      !billingContent.includes("import prisma from '../lib/prisma'"),
      'Zero global superuser prisma imports in src/routes/billing.ts'
    );
    assert(
      !billingContent.includes('resolveBillingTenantId'),
      'Eliminated vulnerable resolveBillingTenantId helper from billing.ts'
    );
    assert(
      !billingContent.includes('8a123d29-99da-4db4-9141-8f6bb9b7233a'),
      'Hardcoded fallback tenant UUID completely removed from billing.ts'
    );
    assert(
      billingContent.split('\n').length <= 800,
      `billing.ts strictly within 800-line limit (${billingContent.split('\n').length} lines)`
    );
    assert(
      billingContent.includes('verifyBillingAdminRole'),
      'verifyBillingAdminRole helper active in billing.ts'
    );
    assert(
      billingContent.includes('verifyPlatformAdminRole'),
      'verifyPlatformAdminRole helper active in billing.ts'
    );

    // ==========================================
    // Setup Test Fixtures in Database
    // ==========================================
    console.log('\n--- Setup: Provisioning Staging Test Fixtures ---');
    const hashedPassword = await bcrypt.hash('TestPass123!@#', 10);

    // Query system roles
    const roleL0 = await prisma.role.findFirst({ where: { level: 'L0_PLATFORM' } });
    const roleL2 = await prisma.role.findFirst({ where: { level: 'L2_COMPANY' } });
    const roleL4 = await prisma.role.findFirst({ where: { level: 'L4_AGENT' } });

    // Create Tenants
    await prisma.tenant.create({
      data: {
        id: TENANT_A_ID,
        name: 'Tenant 03Y Hardening Alpha',
        slug: `t03y-alpha-${Date.now()}`,
        status: 'active',
        updatedAt: new Date(),
      },
    });

    await prisma.tenant.create({
      data: {
        id: TENANT_B_ID,
        name: 'Tenant 03Y Hardening Beta',
        slug: `t03y-beta-${Date.now()}`,
        status: 'active',
        updatedAt: new Date(),
      },
    });

    // Create TenantLimits
    await prisma.tenantLimit.create({
      data: {
        id: randomUUID(),
        tenantId: TENANT_A_ID,
        maxConversations: 5000,
        updatedAt: new Date(),
      },
    });

    // Create Users
    userAdminA = await prisma.user.create({
      data: {
        email: `admin-a-${randomUUID().slice(0, 6)}@test03y.com`,
        name: 'Admin Alpha',
        password: hashedPassword,
        tenantId: TENANT_A_ID,
        role: 'manager',
        status: 'active',
        updatedAt: new Date(),
      },
    });

    userAdminB = await prisma.user.create({
      data: {
        email: `admin-b-${randomUUID().slice(0, 6)}@test03y.com`,
        name: 'Admin Beta',
        password: hashedPassword,
        tenantId: TENANT_B_ID,
        role: 'manager',
        status: 'active',
        updatedAt: new Date(),
      },
    });

    userAgentA = await prisma.user.create({
      data: {
        email: `agent-a-${randomUUID().slice(0, 6)}@test03y.com`,
        name: 'Agent Alpha',
        password: hashedPassword,
        tenantId: TENANT_A_ID,
        role: 'member',
        status: 'active',
        updatedAt: new Date(),
      },
    });

    userSuperAdmin = await prisma.user.create({
      data: {
        email: `superadmin-${randomUUID().slice(0, 6)}@test03y.com`,
        name: 'Platform Super Admin',
        password: hashedPassword,
        tenantId: TENANT_A_ID,
        role: 'super_admin',
        status: 'active',
        updatedAt: new Date(),
      },
    });

    // Create UserRoles
    if (roleL2) {
      await prisma.userRole.create({ data: { userId: userAdminA.id, roleId: roleL2.id, tenantId: TENANT_A_ID } });
      await prisma.userRole.create({ data: { userId: userAdminB.id, roleId: roleL2.id, tenantId: TENANT_B_ID } });
    }
    if (roleL4) {
      await prisma.userRole.create({ data: { userId: userAgentA.id, roleId: roleL4.id, tenantId: TENANT_A_ID } });
    }
    if (roleL0) {
      await prisma.userRole.create({ data: { userId: userSuperAdmin.id, roleId: roleL0.id, tenantId: TENANT_A_ID } });
    }

    // Create User Sessions & JWTs
    const expiry = new Date(Date.now() + 3600 * 1000);

    tokenAdminA = jwt.sign(
      { userId: userAdminA.id, id: userAdminA.id, email: userAdminA.email, tenantId: TENANT_A_ID, role: 'manager', roleLevel: 'L2_COMPANY', nonce: randomUUID() },
      JWT_SECRET
    );
    await prisma.userSession.create({
      data: { id: randomUUID(), userId: userAdminA.id, tenantId: TENANT_A_ID, token: tokenAdminA, expiresAt: expiry, isActive: true },
    });

    tokenAdminB = jwt.sign(
      { userId: userAdminB.id, id: userAdminB.id, email: userAdminB.email, tenantId: TENANT_B_ID, role: 'manager', roleLevel: 'L2_COMPANY', nonce: randomUUID() },
      JWT_SECRET
    );
    await prisma.userSession.create({
      data: { id: randomUUID(), userId: userAdminB.id, tenantId: TENANT_B_ID, token: tokenAdminB, expiresAt: expiry, isActive: true },
    });

    tokenAgentA = jwt.sign(
      { userId: userAgentA.id, id: userAgentA.id, email: userAgentA.email, tenantId: TENANT_A_ID, role: 'member', roleLevel: 'L4_AGENT', nonce: randomUUID() },
      JWT_SECRET
    );
    await prisma.userSession.create({
      data: { id: randomUUID(), userId: userAgentA.id, tenantId: TENANT_A_ID, token: tokenAgentA, expiresAt: expiry, isActive: true },
    });

    tokenSuperAdmin = jwt.sign(
      { userId: userSuperAdmin.id, id: userSuperAdmin.id, email: userSuperAdmin.email, tenantId: TENANT_A_ID, role: 'super_admin', roleLevel: 'L0_PLATFORM', nonce: randomUUID() },
      JWT_SECRET
    );
    await prisma.userSession.create({
      data: { id: randomUUID(), userId: userSuperAdmin.id, tenantId: TENANT_A_ID, token: tokenSuperAdmin, expiresAt: expiry, isActive: true },
    });

    console.log('✓ Test fixtures provisioned successfully.\n');

    // ==========================================
    // 1. Mandatory Unauthenticated Rejection (401)
    // ==========================================
    console.log('--- 1. Mandatory Unauthenticated Rejection (401) ---');

    const resUnauthSummary = await app.inject({ method: 'GET', url: '/api/billing/summary' });
    assert(resUnauthSummary.statusCode === 401, 'Unauthenticated GET /api/billing/summary rejected with 401 Unauthorized');

    const resUnauthQuotaGet = await app.inject({ method: 'GET', url: '/api/billing/quota' });
    assert(resUnauthQuotaGet.statusCode === 401, 'Unauthenticated GET /api/billing/quota rejected with 401 Unauthorized');

    const resUnauthQuotaPut = await app.inject({
      method: 'PUT',
      url: '/api/billing/quota',
      payload: { baseTokenLimit: 9999999, hardStopEnabled: false },
    });
    assert(resUnauthQuotaPut.statusCode === 401, 'Unauthenticated PUT /api/billing/quota rejected with 401 Unauthorized');

    const resUnauthIntent = await app.inject({
      method: 'POST',
      url: '/api/billing/xpay/create-intent',
      payload: { bundleId: 'starter_100k', paymentMethod: 'card' },
    });
    assert(resUnauthIntent.statusCode === 401, 'Unauthenticated POST /api/billing/xpay/create-intent rejected with 401 Unauthorized');

    const resUnauthSandbox = await app.inject({
      method: 'POST',
      url: '/api/billing/xpay/confirm-sandbox',
      payload: { paymentIntentId: 'pi_fake_123' },
    });
    assert(resUnauthSandbox.statusCode === 401, 'Unauthenticated POST /api/billing/xpay/confirm-sandbox rejected with 401 Unauthorized');

    const resUnauthDiscountsGet = await app.inject({ method: 'GET', url: '/api/billing/discounts-and-invoices' });
    assert(resUnauthDiscountsGet.statusCode === 401, 'Unauthenticated GET /api/billing/discounts-and-invoices rejected with 401 Unauthorized');

    const resUnauthDiscountPost = await app.inject({
      method: 'POST',
      url: '/api/billing/discounts',
      payload: { code: 'HACKFREE', type: 'trial_credit', bonusTrialTokens: 1000000 },
    });
    assert(resUnauthDiscountPost.statusCode === 401, 'Unauthenticated POST /api/billing/discounts rejected with 401 Unauthorized');

    const resUnauthInvoiceReq = await app.inject({
      method: 'POST',
      url: '/api/billing/invoices/request',
      payload: { requestedTokens: 500000, grossAmountPkr: 150000 },
    });
    assert(resUnauthInvoiceReq.statusCode === 401, 'Unauthenticated POST /api/billing/invoices/request rejected with 401 Unauthorized');

    const resUnauthInvoiceApprove = await app.inject({
      method: 'POST',
      url: '/api/billing/invoices/inv_fake_123/approve-credit',
      payload: { reason: 'Unauthorized self credit' },
    });
    assert(resUnauthInvoiceApprove.statusCode === 401, 'Unauthenticated POST /api/billing/invoices/:id/approve-credit rejected with 401 Unauthorized');

    // ==========================================
    // 2. Unauthenticated Header Forgery Rejection
    // ==========================================
    console.log('\n--- 2. Unauthenticated Header Forgery Rejection ---');

    const resForgedHeaderQuota = await app.inject({
      method: 'GET',
      url: '/api/billing/quota',
      headers: { 'x-tenant-id': TENANT_A_ID },
    });
    assert(resForgedHeaderQuota.statusCode === 401, 'Passing x-tenant-id without JWT token is rejected with 401 Unauthorized (no header trust)');

    const resForgedHeaderPut = await app.inject({
      method: 'PUT',
      url: '/api/billing/quota',
      headers: { 'x-tenant-id': TENANT_A_ID },
      payload: { baseTokenLimit: 10000000 },
    });
    assert(resForgedHeaderPut.statusCode === 401, 'Passing forged x-tenant-id on PUT /api/billing/quota rejected with 401');

    // ==========================================
    // 3. Role Privilege Boundary Enforcement (L4 Agent Blocked with 403)
    // ==========================================
    console.log('\n--- 3. Role Privilege Boundary Enforcement (L4 Agent Blocked with 403) ---');

    const resAgentSummary = await app.inject({
      method: 'GET',
      url: '/api/billing/summary',
      headers: { authorization: `Bearer ${tokenAgentA}` },
    });
    assert(resAgentSummary.statusCode === 403, 'L4 Agent accessing /api/billing/summary rejected with 403 Forbidden');

    const resAgentQuota = await app.inject({
      method: 'GET',
      url: '/api/billing/quota',
      headers: { authorization: `Bearer ${tokenAgentA}` },
    });
    assert(resAgentQuota.statusCode === 403, 'L4 Agent accessing /api/billing/quota rejected with 403 Forbidden');

    const resAgentQuotaPut = await app.inject({
      method: 'PUT',
      url: '/api/billing/quota',
      headers: { authorization: `Bearer ${tokenAgentA}` },
      payload: { baseTokenLimit: 2000000 },
    });
    assert(resAgentQuotaPut.statusCode === 403, 'L4 Agent updating /api/billing/quota rejected with 403 Forbidden');

    const resAgentDiscounts = await app.inject({
      method: 'GET',
      url: '/api/billing/discounts-and-invoices',
      headers: { authorization: `Bearer ${tokenAgentA}` },
    });
    assert(resAgentDiscounts.statusCode === 403, 'L4 Agent accessing /api/billing/discounts-and-invoices rejected with 403 Forbidden');

    const resAgentDiscountCreate = await app.inject({
      method: 'POST',
      url: '/api/billing/discounts',
      headers: { authorization: `Bearer ${tokenAgentA}` },
      payload: { code: 'AGENTFREE', type: 'percentage', percentageOff: 50 },
    });
    assert(resAgentDiscountCreate.statusCode === 403, 'L4 Agent creating discounts rejected with 403 Forbidden');

    // ==========================================
    // 4. L2 Company Admin Platform Privilege Boundaries
    // ==========================================
    console.log('\n--- 4. L2 Company Admin Platform Privilege Boundaries ---');

    const resL2DiscountCreate = await app.inject({
      method: 'POST',
      url: '/api/billing/discounts',
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: { code: 'L2PROMO', type: 'percentage', percentageOff: 20 },
    });
    assert(resL2DiscountCreate.statusCode === 403, 'L2 Company Admin creating platform discount rejected with 403 Forbidden (Blueprint 6.5)');

    const resL2ApproveCredit = await app.inject({
      method: 'POST',
      url: '/api/billing/invoices/inv_test_123/approve-credit',
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: { reason: 'L2 self approval attempt' },
    });
    assert(resL2ApproveCredit.statusCode === 403, 'L2 Company Admin approving invoice token credit rejected with 403 Forbidden (Blueprint 6.3)');

    // ==========================================
    // 5. Cross-Tenant Isolation (L2 Admin Cannot Operate on Foreign Tenant)
    // ==========================================
    console.log('\n--- 5. Cross-Tenant Isolation ---');

    // Admin A passes x-tenant-id: TENANT_B_ID in attempt to switch tenant
    const resL2SwitchAttempt = await app.inject({
      method: 'GET',
      url: '/api/billing/quota',
      headers: {
        authorization: `Bearer ${tokenAdminA}`,
        'x-tenant-id': TENANT_B_ID,
      },
    });
    // In auth.ts protect middleware, L2 cannot switch tenants -> 403 Forbidden
    assert(resL2SwitchAttempt.statusCode === 403, 'L2 Admin A attempting cross-tenant switch via x-tenant-id rejected with 403 Forbidden (3.2-AUT-16)');

    // ==========================================
    // 6. Payment Webhook Boundary Verification (Wave 4 Batch 4D: Explicitly Disabled with 503)
    // ==========================================
    console.log('\n--- 6. Payment Webhook Boundary Verification (Explicitly Disabled) ---');

    const resWebhookNoSig = await app.inject({
      method: 'POST',
      url: '/api/billing/xpay/webhook',
      payload: { status: 'succeeded', id: 'pi_test_123', metadata: { tenantId: TENANT_A_ID } },
    });
    assert(resWebhookNoSig.statusCode === 503, 'Payment webhook rejected with 503 (disabled provider contract)');

    const resWebhookBadSig = await app.inject({
      method: 'POST',
      url: '/api/billing/xpay/webhook',
      headers: { 'x-signature': 'bad_hmac_signature_value_1234567890abcdef1234567890abcdef' },
      payload: { status: 'succeeded', id: 'pi_test_123', metadata: { tenantId: TENANT_A_ID } },
    });
    assert(resWebhookBadSig.statusCode === 503, 'Payment webhook with invalid HMAC signature rejected with 503 (disabled)');

    const validPayload = {
      status: 'pending',
      id: 'pi_webhook_valid_01',
      metadata: { tenantId: TENANT_A_ID },
    };
    const validRawBody = JSON.stringify(validPayload);
    const validSig = XPayService.computeSignature(validRawBody);

    const resWebhookValid = await app.inject({
      method: 'POST',
      url: '/api/billing/xpay/webhook',
      headers: { 'x-signature': validSig },
      payload: validPayload,
    });
    assert(resWebhookValid.statusCode === 503, 'Payment webhook rejected with 503 Service Unavailable');
    const webhookResData = JSON.parse(resWebhookValid.payload);
    assert(webhookResData.code === 'XPAY_WEBHOOK_DISABLED', 'Webhook returns XPAY_WEBHOOK_DISABLED');

    // Missing tenantId in signed webhook metadata returns 503 (disabled before parsing)
    const noTenantPayload = { status: 'succeeded', id: 'pi_notenant' };
    const noTenantRaw = JSON.stringify(noTenantPayload);
    const noTenantSig = XPayService.computeSignature(noTenantRaw);

    const resWebhookNoTenant = await app.inject({
      method: 'POST',
      url: '/api/billing/xpay/webhook',
      headers: { 'x-signature': noTenantSig },
      payload: noTenantPayload,
    });
    assert(resWebhookNoTenant.statusCode === 503, 'Signed webhook rejected with 503 Service Unavailable');

    // ==========================================
    // 7. Legitimate Authorized Billing Endpoints
    // ==========================================
    console.log('\n--- 7. Legitimate Authorized Billing Endpoints ---');

    const resAdminASummary = await app.inject({
      method: 'GET',
      url: '/api/billing/summary',
      headers: { authorization: `Bearer ${tokenAdminA}` },
    });
    assert(resAdminASummary.statusCode === 200, 'L2 Admin A GET /api/billing/summary returns 200 OK');

    const resAdminAQuota = await app.inject({
      method: 'GET',
      url: '/api/billing/quota',
      headers: { authorization: `Bearer ${tokenAdminA}` },
    });
    assert(resAdminAQuota.statusCode === 200, 'L2 Admin A GET /api/billing/quota returns 200 OK');
    const quotaData = JSON.parse(resAdminAQuota.payload).data;
    assert(quotaData.tenantId === TENANT_A_ID, 'Quota data strictly scoped to authenticated caller tenantId');

    const resCreateIntent = await app.inject({
      method: 'POST',
      url: '/api/billing/xpay/create-intent',
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: { bundleId: 'starter_100k', paymentMethod: 'card' },
    });
    assert(resCreateIntent.statusCode === 200, 'L2 Admin A POST /api/billing/xpay/create-intent returns 200 OK');
    const intentData = JSON.parse(resCreateIntent.payload).data;
    assert(!!intentData.paymentIntentId, 'XPay payment intent generated with unique paymentIntentId');

    const resConfirmSandbox = await app.inject({
      method: 'POST',
      url: '/api/billing/xpay/confirm-sandbox',
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: { paymentIntentId: intentData.paymentIntentId },
    });
    assert(resConfirmSandbox.statusCode === 200, 'L2 Admin A POST /api/billing/xpay/confirm-sandbox returns 200 OK');

    const resInvoiceReq = await app.inject({
      method: 'POST',
      url: '/api/billing/invoices/request',
      headers: { authorization: `Bearer ${tokenAdminA}` },
      payload: { requestedTokens: 100000, grossAmountPkr: 250000 },
    });
    assert(resInvoiceReq.statusCode === 200, 'L2 Admin A POST /api/billing/invoices/request returns 200 OK');
    const createdInvoice = JSON.parse(resInvoiceReq.payload).data;
    assert(createdInvoice.tenantId === TENANT_A_ID, 'Created invoice bound to authenticated caller tenantId');

    // Super Admin approves invoice credit
    const resSuperApprove = await app.inject({
      method: 'POST',
      url: `/api/billing/invoices/${createdInvoice.id}/approve-credit`,
      headers: { authorization: `Bearer ${tokenSuperAdmin}` },
      payload: { reason: 'Verified wire transfer', tenantId: TENANT_A_ID },
    });
    assert(resSuperApprove.statusCode === 200, 'L0 Super Admin POST /api/billing/invoices/:id/approve-credit returns 200 OK');

    // Super Admin creates platform discount rule
    const resSuperDiscount = await app.inject({
      method: 'POST',
      url: '/api/billing/discounts',
      headers: { authorization: `Bearer ${tokenSuperAdmin}` },
      payload: { code: 'SUPERPROMO10', type: 'percentage', percentageOff: 10, tenantId: TENANT_A_ID },
    });
    assert(resSuperDiscount.statusCode === 200, 'L0 Super Admin POST /api/billing/discounts returns 200 OK');

  } catch (err: any) {
    console.error('Test execution error:', err?.message || err);
    failed++;
  } finally {
    // Teardown
    console.log('\n--- Teardown: Cleaning Up Staging Fixtures ---');
    try {
      await prisma.userSession.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } });
      await prisma.user.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } });
      await prisma.tenantLimit.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } });
      await prisma.configuration.deleteMany({ where: { tenantId: { in: [TENANT_A_ID, TENANT_B_ID] } } });
      await prisma.tenant.deleteMany({ where: { id: { in: [TENANT_A_ID, TENANT_B_ID] } } });
      console.log('✓ Teardown complete.\n');
    } catch (cleanupErr: any) {
      console.warn('Teardown warning:', cleanupErr?.message || cleanupErr);
    }
  }

  console.log(`=== Test Results: ${passed} Passed, ${failed} Failed ===`);
  if (failed > 0) {
    process.exit(1);
  }
}

runTests();
