export type EntityContext =
  | 'Tenant'
  | 'User'
  | 'VisitorSession'
  | 'Conversation'
  | 'Lead'
  | 'InterestedClient'
  | 'PotentialClient'
  | 'Department'
  | 'Other';

export interface ScopeUser {
  userId?: number;
  id?: number;
  name?: string;
  email?: string;
  role?: string;
  roleLevel?: string | null;
  tenantId?: string | null;
  activeTenantId?: string | null;
  groupId?: string | null;
  departmentId?: string | null;
}

/**
 * Returns the effective tenant ID for the user context.
 * Prioritizes activeTenantId (from x-tenant-id switcher) over the home tenantId.
 */
export function effectiveTenantId(user: any): string | null {
  if (!user) return null;
  return user.activeTenantId ?? user.tenantId ?? null;
}

/**
 * Applies hierarchical multi-tenancy and department/agent isolation scoping rules to a Prisma `where` clause.
 * Returns a new object without mutating `baseWhere` in place.
 *
 * Hierarchy levels:
 * - L0_PLATFORM: Super-admin / platform operator (cross-tenant access)
 * - L1_GROUP: Multi-company / group manager (all companies within their group)
 * - L2_COMPANY: Company / tenant manager (all departments/agents within their tenant)
 * - L3_DEPARTMENT: Department manager (scoped to their specific department within their tenant)
 * - L4_AGENT: Individual agent (scoped strictly to conversations/leads assigned to them)
 */
export function applyTenantScope(
  baseWhere: any = {},
  user: any,
  entityContext?: EntityContext
): any {
  if (!user) {
    return { ...baseWhere };
  }

  const roleLevel = user.roleLevel || (user.role === 'super_admin' ? 'L0_PLATFORM' : 'L4_AGENT');
  const targetTenantId = effectiveTenantId(user);

  switch (roleLevel) {
    case 'L0_PLATFORM':
      if (user.activeTenantId) {
        if (entityContext === 'Tenant') {
          return { ...baseWhere, id: user.activeTenantId };
        }
        return { ...baseWhere, tenantId: user.activeTenantId };
      }
      return { ...baseWhere };

    case 'L1_GROUP':
      if (user.activeTenantId) {
        if (entityContext === 'Tenant') {
          return { ...baseWhere, id: user.activeTenantId };
        }
        return { ...baseWhere, tenantId: user.activeTenantId };
      }
      if (entityContext === 'Tenant') {
        return {
          ...baseWhere,
          groupId: user.groupId || null,
        };
      }
      return {
        ...baseWhere,
        Tenant: {
          groupId: user.groupId || null,
        },
      };

    case 'L2_COMPANY':
      if (entityContext === 'Tenant') {
        return {
          ...baseWhere,
          id: targetTenantId || null,
        };
      }
      return {
        ...baseWhere,
        tenantId: targetTenantId || null,
      };

    case 'L3_DEPARTMENT': {
      const deptId = user.departmentId;

      if (entityContext === 'Tenant') {
        return {
          ...baseWhere,
          id: targetTenantId || null,
        };
      }

      if (entityContext === 'Department') {
        return {
          ...baseWhere,
          id: deptId || '__NO_DEPARTMENT__',
          tenantId: targetTenantId || null,
        };
      }

      if (entityContext === 'VisitorSession') {
        if (!deptId) {
          return { ...baseWhere, id: -1, tenantId: targetTenantId || null };
        }
        return {
          ...baseWhere,
          tenantId: targetTenantId || null,
          User: { departmentId: deptId },
        };
      }

      if (entityContext === 'Conversation') {
        if (!deptId) {
          return { ...baseWhere, id: -1, tenantId: targetTenantId || null };
        }
        return {
          ...baseWhere,
          tenantId: targetTenantId || null,
          VisitorSession: { User: { departmentId: deptId } },
        };
      }

      if (entityContext === 'Lead') {
        if (!deptId) {
          return { ...baseWhere, id: -1, tenantId: targetTenantId || null };
        }
        return {
          ...baseWhere,
          tenantId: targetTenantId || null,
          User: { departmentId: deptId },
        };
      }

      if (entityContext === 'InterestedClient') {
        if (!deptId) {
          return { ...baseWhere, id: -1, tenantId: targetTenantId || null };
        }
        return {
          ...baseWhere,
          tenantId: targetTenantId || null,
          VisitorSession: { User: { departmentId: deptId } },
        };
      }

      if (entityContext === 'PotentialClient') {
        if (!deptId) {
          return { ...baseWhere, id: -1, tenantId: targetTenantId || null };
        }
        return {
          ...baseWhere,
          tenantId: targetTenantId || null,
          InterestedClient: { VisitorSession: { User: { departmentId: deptId } } },
        };
      }

      return {
        ...baseWhere,
        tenantId: targetTenantId || null,
      };
    }

    case 'L4_AGENT':
    default: {
      const agentUserId = user.id ?? user.userId;

      if (entityContext === 'Tenant') {
        return {
          ...baseWhere,
          id: targetTenantId || null,
        };
      }

      if (entityContext === 'Department') {
        return {
          ...baseWhere,
          id: user.departmentId || '__NO_DEPARTMENT__',
          tenantId: targetTenantId || null,
        };
      }

      if (entityContext === 'VisitorSession') {
        return {
          ...baseWhere,
          tenantId: targetTenantId || null,
          OR: [
            { agentId: agentUserId ?? -1 },
            { assignedUserId: agentUserId ?? -1 },
          ],
        };
      }

      if (entityContext === 'Conversation') {
        return {
          ...baseWhere,
          tenantId: targetTenantId || null,
          VisitorSession: {
            OR: [
              { agentId: agentUserId ?? -1 },
              { assignedUserId: agentUserId ?? -1 },
            ],
          },
        };
      }

      if (entityContext === 'Lead') {
        return {
          ...baseWhere,
          tenantId: targetTenantId || null,
          assignedToId: agentUserId ?? -1,
        };
      }

      if (entityContext === 'InterestedClient') {
        return {
          ...baseWhere,
          tenantId: targetTenantId || null,
          VisitorSession: {
            OR: [
              { agentId: agentUserId ?? -1 },
              { assignedUserId: agentUserId ?? -1 },
            ],
          },
        };
      }

      if (entityContext === 'PotentialClient') {
        return {
          ...baseWhere,
          tenantId: targetTenantId || null,
          InterestedClient: {
            VisitorSession: {
              OR: [
                { agentId: agentUserId ?? -1 },
                { assignedUserId: agentUserId ?? -1 },
              ],
            },
          },
        };
      }

      return {
        ...baseWhere,
        tenantId: targetTenantId || null,
      };
    }
  }
}
