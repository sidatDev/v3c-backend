-- Emergency Zero-Downtime Rollback Script
-- Disables Row-Level Security across all public schema tables in PostgreSQL
DO $$
DECLARE
  r RECORD;
  start_time TIMESTAMPTZ := clock_timestamp();
  elapsed_ms NUMERIC;
BEGIN
  FOR r IN (SELECT tablename FROM pg_tables WHERE schemaname = 'public') LOOP
    EXECUTE 'ALTER TABLE public.' || quote_ident(r.tablename) || ' NO FORCE ROW LEVEL SECURITY;';
    EXECUTE 'ALTER TABLE public.' || quote_ident(r.tablename) || ' DISABLE ROW LEVEL SECURITY;';
  END LOOP;
  elapsed_ms := round(extract(epoch from (clock_timestamp() - start_time)) * 1000, 2);
  RAISE NOTICE 'RLS Rollback completed across all tables in % ms.', elapsed_ms;
END $$;
