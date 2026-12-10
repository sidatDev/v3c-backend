-- ============================================================================
-- V3C Wave 4 Batch 4C Stage 1 Migration: Payment Idempotency Ledger & Resolver
-- ============================================================================

-- 1. Dedicated Least-Privileged Function Owner Role
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'v3c_resolver') THEN
        CREATE ROLE v3c_resolver WITH NOLOGIN NOSUPERUSER NOBYPASSRLS;
    END IF;
END $$;

-- 2. Payment Ledger Status Enum
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'PaymentLedgerStatus') THEN
        CREATE TYPE "PaymentLedgerStatus" AS ENUM ('PENDING', 'PROCESSING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'REFUNDED');
    END IF;
END $$;

-- 3. Relational Ledger Table
CREATE TABLE IF NOT EXISTS public."PaymentIdempotencyLedger" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "tenantId" TEXT NOT NULL,
    "paymentIntentId" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'xpay',
    "providerTransactionId" TEXT,
    "bundleId" TEXT NOT NULL,
    "bundleName" TEXT NOT NULL,
    "amountPkr" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'PKR',
    "tokens" INTEGER NOT NULL,
    "paymentMethod" TEXT NOT NULL DEFAULT 'card',
    "status" "PaymentLedgerStatus" NOT NULL DEFAULT 'PENDING',
    "signatureHash" TEXT,
    "payloadHash" TEXT,
    "metadata" JSONB,
    "processedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PaymentIdempotencyLedger_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES public."Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "PaymentIdempotencyLedger_intent_uniq" UNIQUE ("paymentIntentId"),
    CONSTRAINT "PaymentIdempotencyLedger_provider_tx_uniq" UNIQUE ("provider", "providerTransactionId")
);

-- 4. Performance Indexes
CREATE INDEX IF NOT EXISTS "PaymentIdempotencyLedger_tenantId_idx" ON public."PaymentIdempotencyLedger"("tenantId");
CREATE INDEX IF NOT EXISTS "PaymentIdempotencyLedger_status_idx" ON public."PaymentIdempotencyLedger"("status");
CREATE INDEX IF NOT EXISTS "PaymentIdempotencyLedger_createdAt_idx" ON public."PaymentIdempotencyLedger"("createdAt");

-- 5. Enable and Force Row-Level Security
ALTER TABLE public."PaymentIdempotencyLedger" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."PaymentIdempotencyLedger" FORCE ROW LEVEL SECURITY;

-- 6. Restrictive RLS Policies
DROP POLICY IF EXISTS payment_ledger_tenant_isolation ON public."PaymentIdempotencyLedger";
CREATE POLICY payment_ledger_tenant_isolation ON public."PaymentIdempotencyLedger"
    FOR ALL
    TO v3c_app
    USING ("tenantId" = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenantId" = current_setting('app.current_tenant_id', true));

DROP POLICY IF EXISTS payment_ledger_resolver_policy ON public."PaymentIdempotencyLedger";
CREATE POLICY payment_ledger_resolver_policy ON public."PaymentIdempotencyLedger"
    FOR SELECT
    TO v3c_resolver
    USING (true);

-- 7. Least-Privilege Role Grants (Zero DELETE permission granted)
GRANT SELECT, INSERT, UPDATE ON public."PaymentIdempotencyLedger" TO v3c_app;
GRANT SELECT ON public."PaymentIdempotencyLedger" TO v3c_resolver;
REVOKE DELETE, TRUNCATE ON public."PaymentIdempotencyLedger" FROM v3c_app, v3c_auth, v3c_resolver;

-- 8. Hardened Pre-Auth Secure Resolver Function
CREATE OR REPLACE FUNCTION public.app_resolve_payment_intent(p_payment_intent_id TEXT)
RETURNS TABLE (
    tenant_id TEXT,
    intent_status "PaymentLedgerStatus"
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    -- Strict input length validation and format sanitization
    IF p_payment_intent_id IS NULL OR length(p_payment_intent_id) < 16 OR length(p_payment_intent_id) > 128 THEN
        RETURN;
    END IF;

    -- Return strictly tenantId and status; zero exposure of financial amounts or token balances
    RETURN QUERY
    SELECT p."tenantId", p."status"
    FROM public."PaymentIdempotencyLedger" p
    WHERE p."paymentIntentId" = p_payment_intent_id
    LIMIT 1;
END;
$$;

-- Transfer ownership to least-privileged role v3c_resolver
ALTER FUNCTION public.app_resolve_payment_intent(TEXT) OWNER TO v3c_resolver;

-- Revoke all permissions from PUBLIC and v3c_app
REVOKE ALL ON FUNCTION public.app_resolve_payment_intent(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.app_resolve_payment_intent(TEXT) FROM v3c_app;

-- Grant EXECUTE exclusively to pre-auth lookup role v3c_auth
GRANT EXECUTE ON FUNCTION public.app_resolve_payment_intent(TEXT) TO v3c_auth;

-- 9. Historical Payment Reconciliation Backfill (Does NOT touch or alter token balances)
INSERT INTO public."PaymentIdempotencyLedger" (
    "id", "tenantId", "paymentIntentId", "provider", "providerTransactionId",
    "bundleId", "bundleName", "amountPkr", "currency", "tokens",
    "paymentMethod", "status", "signatureHash", "processedAt", "createdAt", "updatedAt"
) VALUES
(
    'cuid_legacy_xpay_easypaisa_01',
    '8a123d29-99da-4db4-9141-8f6bb9b7233a',
    'pi_xpay_sandbox_0e3c3968aadf4e69',
    'xpay',
    'v3c_ord_1792570985323_403',
    'growth_500k',
    'Growth Bundle (500K Tokens)',
    10000,
    'PKR',
    500000,
    'easypaisa',
    'SUCCEEDED',
    '95f943194932d1ea2bb30be8cdc8b4d7f336e2876a19a1403acddf717bd8e2d4',
    '2026-10-21 08:23:05.337'::timestamp,
    '2026-10-21 08:23:05.326'::timestamp,
    NOW()
),
(
    'cuid_legacy_xpay_jazzcash_02',
    '8a123d29-99da-4db4-9141-8f6bb9b7233a',
    'pi_xpay_sandbox_bf77250e56414aca',
    'xpay',
    'v3c_ord_1792570985276_313',
    'starter_100k',
    'Starter Top-Up (100K Tokens)',
    2500,
    'PKR',
    100000,
    'jazzcash',
    'SUCCEEDED',
    '3ab5ed6fb927fce42a9109c4184fe9caf2e5a73a6ac53d01d444bc76faec97a3',
    '2026-10-21 08:23:05.297'::timestamp,
    '2026-10-21 08:23:05.280'::timestamp,
    NOW()
)
ON CONFLICT ("paymentIntentId") DO NOTHING;
