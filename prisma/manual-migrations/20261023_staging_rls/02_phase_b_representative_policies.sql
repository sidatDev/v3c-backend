-- Phase B: Apply RLS to Representative Table Set
-- Tables: Agent, Department, VisitorSession, Conversation, Lead, KnowledgeBase, Document, KnowledgeChunk

-- 1. Agent
ALTER TABLE "Agent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Agent" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS agent_tenant_isolation_policy ON "Agent";
CREATE POLICY agent_tenant_isolation_policy ON "Agent"
FOR ALL
TO v3c_app, v3c_admin
USING (
  SESSION_USER IN ('postgres', 'v3c_admin')
  OR (
    v3c_current_role_level() = 'L1_GROUP'
    AND "tenantId" IN (SELECT id FROM "Tenant" WHERE "groupId" = v3c_current_group_id())
  )
  OR (
    "tenantId" = v3c_current_tenant_id()
  )
)
WITH CHECK (
  SESSION_USER IN ('postgres', 'v3c_admin')
  OR "tenantId" = v3c_current_tenant_id()
);

-- 2. Department
ALTER TABLE "Department" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Department" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS department_tenant_isolation_policy ON "Department";
CREATE POLICY department_tenant_isolation_policy ON "Department"
FOR ALL
TO v3c_app, v3c_admin
USING (
  SESSION_USER IN ('postgres', 'v3c_admin')
  OR (
    v3c_current_role_level() = 'L1_GROUP'
    AND "tenantId" IN (SELECT id FROM "Tenant" WHERE "groupId" = v3c_current_group_id())
  )
  OR (
    "tenantId" = v3c_current_tenant_id()
    AND (
      v3c_current_role_level() IN ('L2_COMPANY', 'WORKER')
      OR (v3c_current_role_level() = 'L3_DEPARTMENT' AND "id" = v3c_current_department_id())
    )
  )
)
WITH CHECK (
  SESSION_USER IN ('postgres', 'v3c_admin')
  OR (
    "tenantId" = v3c_current_tenant_id()
    AND (
      v3c_current_role_level() = 'L2_COMPANY'
      OR (v3c_current_role_level() = 'L3_DEPARTMENT' AND "id" = v3c_current_department_id())
    )
  )
);

-- 3. VisitorSession
ALTER TABLE "VisitorSession" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "VisitorSession" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS visitor_session_isolation_policy ON "VisitorSession";
CREATE POLICY visitor_session_isolation_policy ON "VisitorSession"
FOR ALL
TO v3c_app, v3c_admin
USING (
  SESSION_USER IN ('postgres', 'v3c_admin')
  OR (
    v3c_current_role_level() = 'L1_GROUP'
    AND "tenantId" IN (SELECT id FROM "Tenant" WHERE "groupId" = v3c_current_group_id())
  )
  OR (
    "tenantId" = v3c_current_tenant_id()
    AND (
      v3c_current_role_level() IN ('L2_COMPANY', 'PUBLIC_WIDGET', 'WORKER')
      OR (
        v3c_current_role_level() = 'L3_DEPARTMENT'
        AND EXISTS (
          SELECT 1 FROM "User" u 
          WHERE (u.id = "VisitorSession"."agentId" OR u.id = "VisitorSession"."assignedUserId")
          AND u."departmentId" = v3c_current_department_id()
        )
      )
      OR (
        v3c_current_role_level() = 'L4_AGENT'
        AND (
          "VisitorSession"."agentId" = v3c_current_user_id()
          OR "VisitorSession"."assignedUserId" = v3c_current_user_id()
        )
      )
    )
  )
)
WITH CHECK (
  SESSION_USER IN ('postgres', 'v3c_admin')
  OR (
    "tenantId" = v3c_current_tenant_id()
    AND (
      v3c_current_role_level() IN ('L2_COMPANY', 'PUBLIC_WIDGET', 'WORKER')
      OR (
        v3c_current_role_level() = 'L3_DEPARTMENT'
        AND EXISTS (
          SELECT 1 FROM "User" u 
          WHERE (u.id = "VisitorSession"."agentId" OR u.id = "VisitorSession"."assignedUserId")
          AND u."departmentId" = v3c_current_department_id()
        )
      )
      OR (
        v3c_current_role_level() = 'L4_AGENT'
        AND (
          "VisitorSession"."agentId" = v3c_current_user_id()
          OR "VisitorSession"."assignedUserId" = v3c_current_user_id()
        )
      )
    )
  )
);

-- 4. Conversation
ALTER TABLE "Conversation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Conversation" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS conversation_isolation_policy ON "Conversation";
CREATE POLICY conversation_isolation_policy ON "Conversation"
FOR ALL
TO v3c_app, v3c_admin
USING (
  SESSION_USER IN ('postgres', 'v3c_admin')
  OR (
    v3c_current_role_level() = 'L1_GROUP'
    AND "tenantId" IN (SELECT id FROM "Tenant" WHERE "groupId" = v3c_current_group_id())
  )
  OR (
    "tenantId" = v3c_current_tenant_id()
    AND (
      v3c_current_role_level() IN ('L2_COMPANY', 'PUBLIC_WIDGET', 'WORKER')
      OR (
        v3c_current_role_level() = 'L3_DEPARTMENT'
        AND EXISTS (
          SELECT 1 FROM "VisitorSession" vs
          JOIN "User" u ON (u.id = vs."agentId" OR u.id = vs."assignedUserId")
          WHERE vs.id = "Conversation"."visitorSessionId"
          AND u."departmentId" = v3c_current_department_id()
        )
      )
      OR (
        v3c_current_role_level() = 'L4_AGENT'
        AND EXISTS (
          SELECT 1 FROM "VisitorSession" vs
          WHERE vs.id = "Conversation"."visitorSessionId"
          AND (vs."agentId" = v3c_current_user_id() OR vs."assignedUserId" = v3c_current_user_id())
        )
      )
    )
  )
)
WITH CHECK (
  SESSION_USER IN ('postgres', 'v3c_admin')
  OR (
    "tenantId" = v3c_current_tenant_id()
    AND (
      v3c_current_role_level() IN ('L2_COMPANY', 'PUBLIC_WIDGET', 'WORKER')
      OR (
        v3c_current_role_level() = 'L3_DEPARTMENT'
        AND EXISTS (
          SELECT 1 FROM "VisitorSession" vs
          JOIN "User" u ON (u.id = vs."agentId" OR u.id = vs."assignedUserId")
          WHERE vs.id = "Conversation"."visitorSessionId"
          AND u."departmentId" = v3c_current_department_id()
        )
      )
      OR (
        v3c_current_role_level() = 'L4_AGENT'
        AND EXISTS (
          SELECT 1 FROM "VisitorSession" vs
          WHERE vs.id = "Conversation"."visitorSessionId"
          AND (vs."agentId" = v3c_current_user_id() OR vs."assignedUserId" = v3c_current_user_id())
        )
      )
    )
  )
);

-- 5. Lead
ALTER TABLE "Lead" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Lead" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS lead_isolation_policy ON "Lead";
CREATE POLICY lead_isolation_policy ON "Lead"
FOR ALL
TO v3c_app, v3c_admin
USING (
  SESSION_USER IN ('postgres', 'v3c_admin')
  OR (
    v3c_current_role_level() = 'L1_GROUP'
    AND "tenantId" IN (SELECT id FROM "Tenant" WHERE "groupId" = v3c_current_group_id())
  )
  OR (
    "tenantId" = v3c_current_tenant_id()
    AND (
      v3c_current_role_level() IN ('L2_COMPANY', 'PUBLIC_WIDGET', 'WORKER')
      OR (
        v3c_current_role_level() = 'L3_DEPARTMENT'
        AND EXISTS (
          SELECT 1 FROM "User" u
          WHERE u.id = "Lead"."assignedToId"
          AND u."departmentId" = v3c_current_department_id()
        )
      )
      OR (
        v3c_current_role_level() = 'L4_AGENT'
        AND "Lead"."assignedToId" = v3c_current_user_id()
      )
    )
  )
)
WITH CHECK (
  SESSION_USER IN ('postgres', 'v3c_admin')
  OR (
    "tenantId" = v3c_current_tenant_id()
    AND (
      v3c_current_role_level() IN ('L2_COMPANY', 'PUBLIC_WIDGET', 'WORKER')
      OR (
        v3c_current_role_level() = 'L3_DEPARTMENT'
        AND EXISTS (
          SELECT 1 FROM "User" u
          WHERE u.id = "Lead"."assignedToId"
          AND u."departmentId" = v3c_current_department_id()
        )
      )
      OR (
        v3c_current_role_level() = 'L4_AGENT'
        AND "Lead"."assignedToId" = v3c_current_user_id()
      )
    )
  )
);

-- 6. KnowledgeBase
ALTER TABLE "KnowledgeBase" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "KnowledgeBase" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS knowledge_base_isolation_policy ON "KnowledgeBase";
CREATE POLICY knowledge_base_isolation_policy ON "KnowledgeBase"
FOR ALL
TO v3c_app, v3c_admin
USING (
  SESSION_USER IN ('postgres', 'v3c_admin')
  OR (
    v3c_current_role_level() = 'L1_GROUP'
    AND "tenantId" IN (SELECT id FROM "Tenant" WHERE "groupId" = v3c_current_group_id())
  )
  OR (
    "tenantId" = v3c_current_tenant_id()
  )
)
WITH CHECK (
  SESSION_USER IN ('postgres', 'v3c_admin')
  OR "tenantId" = v3c_current_tenant_id()
);

-- 7. Document (Child table)
ALTER TABLE "Document" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Document" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS document_isolation_policy ON "Document";
CREATE POLICY document_isolation_policy ON "Document"
FOR ALL
TO v3c_app, v3c_admin
USING (
  SESSION_USER IN ('postgres', 'v3c_admin')
  OR EXISTS (
    SELECT 1 FROM "KnowledgeBase" kb
    WHERE kb.id = "Document"."kbId"
    AND kb."tenantId" = v3c_current_tenant_id()
  )
)
WITH CHECK (
  SESSION_USER IN ('postgres', 'v3c_admin')
  OR EXISTS (
    SELECT 1 FROM "KnowledgeBase" kb
    WHERE kb.id = "Document"."kbId"
    AND kb."tenantId" = v3c_current_tenant_id()
  )
);

-- 8. KnowledgeChunk (Child table)
ALTER TABLE "KnowledgeChunk" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "KnowledgeChunk" FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS knowledge_chunk_isolation_policy ON "KnowledgeChunk";
CREATE POLICY knowledge_chunk_isolation_policy ON "KnowledgeChunk"
FOR ALL
TO v3c_app, v3c_admin
USING (
  SESSION_USER IN ('postgres', 'v3c_admin')
  OR EXISTS (
    SELECT 1 FROM "KnowledgeBase" kb
    WHERE kb.id = "KnowledgeChunk"."kbId"
    AND kb."tenantId" = v3c_current_tenant_id()
  )
)
WITH CHECK (
  SESSION_USER IN ('postgres', 'v3c_admin')
  OR EXISTS (
    SELECT 1 FROM "KnowledgeBase" kb
    WHERE kb.id = "KnowledgeChunk"."kbId"
    AND kb."tenantId" = v3c_current_tenant_id()
  )
);
