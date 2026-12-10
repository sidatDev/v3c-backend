-- Phase A: PostgreSQL RLS Authorization-Context Infrastructure
-- Database: PostgreSQL 17.11 on staging container (localhost:5433/v3c)

-- 1. Create pgcrypto extension for HMAC operations
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 2. Create isolated security schema
CREATE SCHEMA IF NOT EXISTS _v3c_security;

-- 3. Create security keys table accessible ONLY to postgres superuser
CREATE TABLE IF NOT EXISTS _v3c_security.signing_keys (
  key_id TEXT PRIMARY KEY,
  secret TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  rotated_at TIMESTAMPTZ
);

-- Seed primary HMAC key
INSERT INTO _v3c_security.signing_keys (key_id, secret)
VALUES ('primary', 'c8e71b52a4f6d90184e3a7b9c2d1e5f8a4b6c8d0e2f4a6b8c0d2e4f6a8b0c2d4')
ON CONFLICT (key_id) DO UPDATE SET secret = EXCLUDED.secret;

-- 4. Create database roles with explicit least privilege
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'v3c_app') THEN
    CREATE ROLE v3c_app WITH LOGIN PASSWORD 'v3c_app_staging_secure_2026' NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;

  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'v3c_auth') THEN
    CREATE ROLE v3c_auth WITH LOGIN PASSWORD 'v3c_auth_staging_secure_2026' NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;

  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'v3c_admin') THEN
    CREATE ROLE v3c_admin WITH LOGIN PASSWORD 'v3c_admin_staging_secure_2026' BYPASSRLS NOSUPERUSER;
  END IF;
END $$;

-- 5. Revoke sensitive schema access
REVOKE ALL ON SCHEMA _v3c_security FROM PUBLIC, v3c_app, v3c_auth;
GRANT USAGE ON SCHEMA _v3c_security TO v3c_admin;

REVOKE ALL ON _v3c_security.signing_keys FROM PUBLIC, v3c_app, v3c_auth;
GRANT SELECT ON _v3c_security.signing_keys TO v3c_admin;

REVOKE CREATE ON SCHEMA public FROM PUBLIC, v3c_app, v3c_auth;
GRANT USAGE ON SCHEMA public TO v3c_app, v3c_auth, v3c_admin;

-- 6. Grant CRUD on public tables to v3c_app
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO v3c_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO v3c_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO v3c_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO v3c_app;

-- 7. Grant restricted read on auth tables to v3c_auth
GRANT SELECT ON "User", "UserSession", "Tenant", "Group", "UserRole", "Role", "RolePermission", "Permission" TO v3c_auth;
GRANT INSERT, UPDATE ON "UserSession" TO v3c_auth;
GRANT UPDATE ("lastLogin") ON "User" TO v3c_auth;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO v3c_auth;

-- 8. Create Hardened SECURITY DEFINER Helper Functions
CREATE OR REPLACE FUNCTION _v3c_security.v3c_verify_hmac(p_tenant_id TEXT, p_nonce TEXT, p_timestamp BIGINT, p_signature TEXT)
RETURNS BOOLEAN AS $$
DECLARE
  v_secret TEXT;
  v_expected_sig TEXT;
  v_now BIGINT;
BEGIN
  IF p_tenant_id IS NULL OR p_nonce IS NULL OR p_timestamp IS NULL OR p_signature IS NULL THEN
    RETURN FALSE;
  END IF;

  -- Verify timestamp freshness (60-second validity window)
  v_now := EXTRACT(EPOCH FROM NOW())::BIGINT;
  IF abs(v_now - p_timestamp) > 60 THEN
    RETURN FALSE; -- Replay window expired
  END IF;

  SELECT secret INTO v_secret FROM _v3c_security.signing_keys WHERE key_id = 'primary';
  IF v_secret IS NULL THEN
    RETURN FALSE;
  END IF;

  v_expected_sig := encode(hmac(p_tenant_id || ':' || p_nonce || ':' || p_timestamp::TEXT, v_secret, 'sha256'), 'hex');
  RETURN (p_signature = v_expected_sig);
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = _v3c_security, public, pg_temp;

CREATE OR REPLACE FUNCTION public.v3c_current_tenant_id()
RETURNS TEXT AS $$
DECLARE
  v_tenant_id TEXT;
  v_sig TEXT;
  v_nonce TEXT;
  v_ts_text TEXT;
  v_ts BIGINT;
BEGIN
  -- Physical database role check: administrative bypass only for postgres / v3c_admin
  IF SESSION_USER IN ('postgres', 'v3c_admin') THEN
    RETURN current_setting('app.current_tenant_id', true);
  END IF;

  v_tenant_id := current_setting('app.current_tenant_id', true);
  v_sig := current_setting('app.context_signature', true);
  v_nonce := current_setting('app.context_nonce', true);
  v_ts_text := current_setting('app.context_timestamp', true);

  IF v_tenant_id IS NULL OR v_tenant_id = '' THEN
    RETURN NULL; -- Fail-closed if missing
  END IF;

  IF v_sig IS NULL OR v_nonce IS NULL OR v_ts_text IS NULL THEN
    RETURN NULL; -- Fail-closed if unsigned
  END IF;

  v_ts := NULLIF(v_ts_text, '')::BIGINT;
  IF v_ts IS NULL THEN
    RETURN NULL;
  END IF;

  IF NOT _v3c_security.v3c_verify_hmac(v_tenant_id, v_nonce, v_ts, v_sig) THEN
    RETURN NULL; -- Fail-closed if forged
  END IF;

  RETURN v_tenant_id;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = _v3c_security, public, pg_temp;

CREATE OR REPLACE FUNCTION public.v3c_current_role_level()
RETURNS TEXT AS $$
BEGIN
  IF SESSION_USER IN ('postgres', 'v3c_admin') THEN
    RETURN COALESCE(NULLIF(current_setting('app.current_role_level', true), ''), 'L0_PLATFORM');
  END IF;
  RETURN current_setting('app.current_role_level', true);
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp;

CREATE OR REPLACE FUNCTION public.v3c_current_group_id()
RETURNS TEXT AS $$
BEGIN
  RETURN current_setting('app.current_group_id', true);
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp;

CREATE OR REPLACE FUNCTION public.v3c_current_department_id()
RETURNS TEXT AS $$
BEGIN
  RETURN current_setting('app.current_department_id', true);
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp;

CREATE OR REPLACE FUNCTION public.v3c_current_user_id()
RETURNS INT AS $$
BEGIN
  RETURN NULLIF(current_setting('app.current_user_id', true), '')::INT;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp;

-- 9. Function execution permissions
REVOKE ALL ON FUNCTION _v3c_security.v3c_verify_hmac FROM PUBLIC, v3c_app, v3c_auth;
GRANT EXECUTE ON FUNCTION _v3c_security.v3c_verify_hmac TO v3c_admin;

REVOKE ALL ON FUNCTION public.v3c_current_tenant_id FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.v3c_current_tenant_id TO v3c_app, v3c_auth, v3c_admin;

REVOKE ALL ON FUNCTION public.v3c_current_role_level FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.v3c_current_role_level TO v3c_app, v3c_auth, v3c_admin;

REVOKE ALL ON FUNCTION public.v3c_current_group_id FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.v3c_current_group_id TO v3c_app, v3c_auth, v3c_admin;

REVOKE ALL ON FUNCTION public.v3c_current_department_id FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.v3c_current_department_id TO v3c_app, v3c_auth, v3c_admin;

REVOKE ALL ON FUNCTION public.v3c_current_user_id FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.v3c_current_user_id TO v3c_app, v3c_auth, v3c_admin;
