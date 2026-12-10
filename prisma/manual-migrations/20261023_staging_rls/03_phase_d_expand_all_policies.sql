-- Phase D: Expand RLS to All Remaining Database Tables
-- Applies to all remaining tenant-specific tables and child tables in schema public

-- 1. User Table (Supports auth service, L0-L4)
ALTER TABLE "User" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "User" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS user_tenant_isolation_policy ON "User";
CREATE POLICY user_tenant_isolation_policy ON "User"
FOR ALL TO v3c_app, v3c_auth, v3c_admin
USING (
  SESSION_USER IN ('postgres', 'v3c_admin', 'v3c_auth')
  OR v3c_current_role_level() IN ('L0_PLATFORM', 'AUTH_SERVICE')
  OR (v3c_current_role_level() = 'L1_GROUP' AND "tenantId" IN (SELECT id FROM "Tenant" WHERE "groupId" = v3c_current_group_id()))
  OR (
    "tenantId" = v3c_current_tenant_id()
    AND (
      v3c_current_role_level() IN ('L2_COMPANY', 'WORKER', 'PUBLIC_WIDGET')
      OR (v3c_current_role_level() = 'L3_DEPARTMENT' AND "departmentId" = v3c_current_department_id())
      OR (v3c_current_role_level() = 'L4_AGENT' AND "id" = v3c_current_user_id())
    )
  )
)
WITH CHECK (
  SESSION_USER IN ('postgres', 'v3c_admin', 'v3c_auth')
  OR v3c_current_role_level() IN ('L0_PLATFORM', 'AUTH_SERVICE')
  OR (
    "tenantId" = v3c_current_tenant_id()
    AND v3c_current_role_level() IN ('L2_COMPANY', 'WORKER')
  )
);

-- 2. UserSession Table
ALTER TABLE "UserSession" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "UserSession" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS user_session_isolation_policy ON "UserSession";
CREATE POLICY user_session_isolation_policy ON "UserSession"
FOR ALL TO v3c_app, v3c_auth, v3c_admin
USING (
  SESSION_USER IN ('postgres', 'v3c_admin', 'v3c_auth')
  OR v3c_current_role_level() IN ('L0_PLATFORM', 'AUTH_SERVICE')
  OR (v3c_current_role_level() = 'L1_GROUP' AND "tenantId" IN (SELECT id FROM "Tenant" WHERE "groupId" = v3c_current_group_id()))
  OR ("tenantId" = v3c_current_tenant_id())
)
WITH CHECK (
  SESSION_USER IN ('postgres', 'v3c_admin', 'v3c_auth')
  OR v3c_current_role_level() IN ('L0_PLATFORM', 'AUTH_SERVICE')
  OR "tenantId" = v3c_current_tenant_id()
);

-- 3. Standard Direct Tenant Tables
DO $$
DECLARE
  tbl TEXT;
  tbls TEXT[] := ARRAY[
    'AdminProfile', 'AgentTopicLink', 'AiLog', 'AuditLog', 'Configuration',
    'ConversationEvaluation', 'CrawledPage', 'DocumentChunk', 'Domain',
    'Escalation', 'GuardrailConfig', 'GuardrailLog', 'Integration',
    'IntegrationLog', 'InterestedClient', 'Invoice', 'KnowledgeBaseEntry',
    'Note', 'Notification', 'PaymentMethod', 'Persona', 'Plan',
    'PotentialClient', 'Product', 'QuickQuestion', 'RetrievalConfig',
    'Role', 'Secret', 'Subscription', 'TeamMember', 'TenantLimit',
    'Usage', 'UserRole', 'Visitor', 'VoipCall', 'VoipConfig', 'WidgetConfig'
  ];
BEGIN
  FOREACH tbl IN ARRAY tbls LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', tbl || '_tenant_isolation_policy', tbl);
    EXECUTE format('
      CREATE POLICY %I ON public.%I
      FOR ALL TO v3c_app, v3c_admin
      USING (
        SESSION_USER IN (''postgres'', ''v3c_admin'')
        OR (v3c_current_role_level() = ''L1_GROUP'' AND "tenantId" IN (SELECT id FROM "Tenant" WHERE "groupId" = v3c_current_group_id()))
        OR ("tenantId" = v3c_current_tenant_id())
      )
      WITH CHECK (
        SESSION_USER IN (''postgres'', ''v3c_admin'')
        OR "tenantId" = v3c_current_tenant_id()
      );
    ', tbl || '_tenant_isolation_policy', tbl);
  END LOOP;
END $$;

-- 4. llamaindexnode (tenant_id column)
ALTER TABLE "llamaindexnode" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "llamaindexnode" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS llamaindexnode_tenant_isolation_policy ON "llamaindexnode";
CREATE POLICY llamaindexnode_tenant_isolation_policy ON "llamaindexnode"
FOR ALL TO v3c_app, v3c_admin
USING (
  SESSION_USER IN ('postgres', 'v3c_admin')
  OR (v3c_current_role_level() = 'L1_GROUP' AND "tenant_id" IN (SELECT id FROM "Tenant" WHERE "groupId" = v3c_current_group_id()))
  OR ("tenant_id" = v3c_current_tenant_id())
)
WITH CHECK (
  SESSION_USER IN ('postgres', 'v3c_admin')
  OR "tenant_id" = v3c_current_tenant_id()
);

-- 5. Child Tables Linked by Foreign Key
-- 5a. IntegrationTool (links to Integration via integrationId)
ALTER TABLE "IntegrationTool" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "IntegrationTool" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS integration_tool_isolation_policy ON "IntegrationTool";
CREATE POLICY integration_tool_isolation_policy ON "IntegrationTool"
FOR ALL TO v3c_app, v3c_admin
USING (
  SESSION_USER IN ('postgres', 'v3c_admin')
  OR EXISTS (SELECT 1 FROM "Integration" i WHERE i.id = "IntegrationTool"."integrationId" AND i."tenantId" = v3c_current_tenant_id())
)
WITH CHECK (
  SESSION_USER IN ('postgres', 'v3c_admin')
  OR EXISTS (SELECT 1 FROM "Integration" i WHERE i.id = "IntegrationTool"."integrationId" AND i."tenantId" = v3c_current_tenant_id())
);

-- 5b. PersonaVersion (links to Persona via personaId)
ALTER TABLE "PersonaVersion" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "PersonaVersion" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS persona_version_isolation_policy ON "PersonaVersion";
CREATE POLICY persona_version_isolation_policy ON "PersonaVersion"
FOR ALL TO v3c_app, v3c_admin
USING (
  SESSION_USER IN ('postgres', 'v3c_admin')
  OR EXISTS (SELECT 1 FROM "Persona" p WHERE p.id = "PersonaVersion"."personaId" AND p."tenantId" = v3c_current_tenant_id())
)
WITH CHECK (
  SESSION_USER IN ('postgres', 'v3c_admin')
  OR EXISTS (SELECT 1 FROM "Persona" p WHERE p.id = "PersonaVersion"."personaId" AND p."tenantId" = v3c_current_tenant_id())
);

-- 5c. RefreshToken (links to User via userId)
ALTER TABLE "RefreshToken" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "RefreshToken" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS refresh_token_isolation_policy ON "RefreshToken";
CREATE POLICY refresh_token_isolation_policy ON "RefreshToken"
FOR ALL TO v3c_app, v3c_auth, v3c_admin
USING (
  SESSION_USER IN ('postgres', 'v3c_admin', 'v3c_auth')
  OR EXISTS (SELECT 1 FROM "User" u WHERE u.id = "RefreshToken"."userId" AND u."tenantId" = v3c_current_tenant_id())
)
WITH CHECK (
  SESSION_USER IN ('postgres', 'v3c_admin', 'v3c_auth')
  OR EXISTS (SELECT 1 FROM "User" u WHERE u.id = "RefreshToken"."userId" AND u."tenantId" = v3c_current_tenant_id())
);

-- 5d. RolePermission (links to Role via roleId)
ALTER TABLE "RolePermission" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "RolePermission" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS role_permission_isolation_policy ON "RolePermission";
CREATE POLICY role_permission_isolation_policy ON "RolePermission"
FOR ALL TO v3c_app, v3c_auth, v3c_admin
USING (
  SESSION_USER IN ('postgres', 'v3c_admin', 'v3c_auth')
  OR EXISTS (SELECT 1 FROM "Role" r WHERE r.id = "RolePermission"."roleId" AND (r."tenantId" = v3c_current_tenant_id() OR r."isSystem" = true OR r."tenantId" IS NULL))
)
WITH CHECK (
  SESSION_USER IN ('postgres', 'v3c_admin', 'v3c_auth')
  OR EXISTS (SELECT 1 FROM "Role" r WHERE r.id = "RolePermission"."roleId" AND (r."tenantId" = v3c_current_tenant_id() OR r."isSystem" = true OR r."tenantId" IS NULL))
);
