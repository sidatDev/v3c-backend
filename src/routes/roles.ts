import { FastifyInstance, FastifyPluginOptions } from 'fastify';
import { protect } from '../middleware/auth';
import { restrictTo, ROLE_LEVEL_RANK } from '../middleware/rbac';
import { AppError } from '../middleware/error';

export default async function rolesRoutes(fastify: FastifyInstance, options: FastifyPluginOptions) {

  // @route   GET /api/roles/permissions
  // @desc    Get list of all available system permissions (read-only catalog)
  fastify.get('/permissions', { preHandler: protect }, async (request, reply) => {
    const db = request.prisma;
    if (!db) {
      throw new AppError('Unauthorized: Database session context missing', 401);
    }

    const permissions = await db.permission.findMany();
    return {
      status: 'success',
      data: permissions.map((p: any) => ({
        id: p.id,
        resource: p.resource,
        action: p.action,
        description: p.description
      }))
    };
  });

  // @route   GET /api/roles
  // @desc    Get list of available roles (System roles + tenant-scoped custom roles via PostgreSQL RLS)
  fastify.get('/', { preHandler: protect }, async (request, reply) => {
    const db = request.prisma;
    if (!db) {
      throw new AppError('Unauthorized: Database session context missing', 401);
    }

    const isSuperAdmin = request.user?.roleLevel === 'L0_PLATFORM' || request.user?.role === 'super_admin';

    // Under PostgreSQL RLS (v3c_app), Role_tenant_isolation_policy automatically allows
    // rows where tenantId = v3c_current_tenant_id() OR isSystem = true.
    const roles = await db.role.findMany({
      include: {
        RolePermission: {
          include: { Permission: true }
        }
      },
      orderBy: { createdAt: 'asc' }
    });

    return {
      status: 'success',
      data: roles.map((role: any) => ({
        id: role.id,
        name: role.name,
        description: role.description,
        isSystem: role.isSystem,
        level: role.level,
        tenantId: role.tenantId,
        permissions: role.RolePermission?.map((rp: any) => `${rp.Permission.resource}:${rp.Permission.action}`) || []
      }))
    };
  });

  // @route   POST /api/roles
  // @desc    Create a custom tenant-scoped role
  fastify.post('/', { preHandler: [protect, restrictTo('roles', 'manage')] }, async (request, reply) => {
    const db = request.prisma;
    if (!db) {
      throw new AppError('Unauthorized: Database session context missing', 401);
    }

    const isSuperAdmin = request.user!.role === 'super_admin' || request.user?.roleLevel === 'L0_PLATFORM';
    const tenantId = isSuperAdmin ? (request.body as any).tenantId : request.user!.tenantId;

    if (!isSuperAdmin && !tenantId) {
      throw new AppError('Tenant context required: Managers can only create tenant-scoped custom roles.', 403);
    }

    const { name, description, permissions, level } = request.body as any;

    if (!name || typeof name !== 'string' || !name.trim()) {
      throw new AppError('Role name is required.', 400);
    }

    const callerLevel = request.user?.roleLevel || (request.user?.role === 'super_admin' ? 'L0_PLATFORM' : 'L4_AGENT');
    const callerRank = ROLE_LEVEL_RANK[callerLevel] ?? 4;
    let assignedLevel: any = 'L4_AGENT';

    // Blueprint 3.1-ROL-07: Privilege Escalation Prevention
    if (level) {
      if (!isSuperAdmin) {
        const requestedRank = ROLE_LEVEL_RANK[level] ?? 4;
        // Cannot create a role with rank equal to or higher than caller, and non-L0 cannot create L0 or L1
        if (requestedRank <= callerRank || level === 'L0_PLATFORM' || level === 'L1_GROUP') {
          throw new AppError('Privilege escalation prohibited: Cannot create role with equal or higher privilege level than your own.', 403);
        }
      }
      assignedLevel = level;
    } else {
      assignedLevel = isSuperAdmin ? 'L0_PLATFORM' : (callerLevel === 'L1_GROUP' ? 'L2_COMPANY' : 'L4_AGENT');
    }

    // Verify role name collision within caller scope (tenant custom roles and system roles)
    const existing = await db.role.findFirst({
      where: {
        name: name.trim(),
        OR: [
          { isSystem: true },
          { tenantId }
        ]
      }
    });
    if (existing) {
      throw new AppError('A role with this name already exists in the scope.', 400);
    }

    // Pre-resolve permissions if supplied
    let targetPerms: { id: string }[] = [];
    if (permissions && Array.isArray(permissions) && permissions.length > 0) {
      targetPerms = await db.permission.findMany({
        where: {
          OR: permissions.map((permKey: string) => {
            const [resource, action] = permKey.split(':');
            return { resource, action };
          })
        },
        select: { id: true }
      });
    }

    // Atomic transaction under v3c_app for role creation and permission bindings
    const createdRole = await db.$scopedTransaction(async (tx: any) => {
      // 1. Create Role (strictly bound to tenantId; isSystem always false for non-superadmin)
      const role = await tx.role.create({
        data: {
          name: name.trim(),
          description: description || null,
          tenantId: isSuperAdmin ? ((request.body as any).tenantId || null) : tenantId,
          isSystem: false,
          level: assignedLevel,
          updatedAt: new Date()
        }
      });

      // 2. Bind Permissions in bulk
      if (targetPerms.length > 0) {
        await tx.rolePermission.createMany({
          data: targetPerms.map(p => ({
            roleId: role.id,
            permissionId: p.id
          })),
          skipDuplicates: true
        });
      }

      return role;
    });

    // Log action
    request.auditLog = {
      action: 'CREATE_ROLE',
      resourceType: 'Role',
      resourceId: createdRole.id,
      details: { name: createdRole.name, tenantId: createdRole.tenantId, level: createdRole.level }
    };

    reply.status(201);
    return {
      status: 'success',
      data: createdRole
    };
  });

  // @route   PUT /api/roles/:id/permissions
  // @desc    Update permissions mapping on a custom role and atomically invalidate active sessions/tokens
  fastify.put('/:id/permissions', { preHandler: [protect, restrictTo('roles', 'manage')] }, async (request, reply) => {
    const db = request.prisma;
    if (!db) {
      throw new AppError('Unauthorized: Database session context missing', 401);
    }

    const roleId = (request.params as any).id;
    const { permissions } = request.body as any;
    const isSuperAdmin = request.user!.role === 'super_admin' || request.user?.roleLevel === 'L0_PLATFORM';
    const tenantId = request.user!.tenantId;

    if (!permissions || !Array.isArray(permissions)) {
      throw new AppError('Permissions array is required.', 400);
    }

    // Fetch target role under PostgreSQL RLS
    const role = await db.role.findFirst({
      where: { id: roleId }
    });
    if (!role) {
      throw new AppError('Role not found.', 404);
    }

    // Blueprint 3.1-ROL-03 & 14.1-15: System roles cannot be modified by tenant administrators
    if (role.isSystem && !isSuperAdmin) {
      throw new AppError('Built-in system roles cannot be modified.', 403);
    }

    // Cross-tenant boundary check
    if (!isSuperAdmin && role.tenantId && role.tenantId !== tenantId) {
      throw new AppError('Role not found or outside tenant scope.', 404);
    }

    // Blueprint 3.1-ROL-07: Cannot modify permissions of roles with equal or higher rank
    const callerLevel = request.user?.roleLevel || (request.user?.role === 'super_admin' ? 'L0_PLATFORM' : 'L4_AGENT');
    const callerRank = ROLE_LEVEL_RANK[callerLevel] ?? 4;
    const targetRank = ROLE_LEVEL_RANK[role.level] ?? 4;
    if (!isSuperAdmin && targetRank <= callerRank) {
      throw new AppError('Privilege escalation prohibited: Cannot modify permissions of a role with equal or higher level than your own.', 403);
    }

    // 1. Resolve all target permissions in a single query
    const targetPerms = permissions.length > 0 ? await db.permission.findMany({
      where: {
        OR: permissions.map((permKey: string) => {
          const [resource, action] = permKey.split(':');
          return { resource, action };
        })
      },
      select: { id: true }
    }) : [];

    // Atomic transaction: replace permissions and invalidate all active sessions & refresh tokens (Blueprint 3.2-AUT-15 & 14.1-10)
    await db.$scopedTransaction(async (tx: any) => {
      // 2. Delete all existing mappings for the role
      await tx.rolePermission.deleteMany({ where: { roleId } });

      // 3. Create new mappings in bulk
      if (targetPerms.length > 0) {
        await tx.rolePermission.createMany({
          data: targetPerms.map((p: any) => ({
            roleId,
            permissionId: p.id
          })),
          skipDuplicates: true
        });
      }

      // 4. Invalidate active sessions AND refresh tokens of all users assigned this role so new permissions take effect immediately
      const affectedUserRoles = await tx.userRole.findMany({
        where: { roleId },
        select: { userId: true }
      });

      if (affectedUserRoles.length > 0) {
        const userIds = affectedUserRoles.map((ur: any) => ur.userId);
        await tx.userSession.updateMany({
          where: { userId: { in: userIds } },
          data: { isActive: false }
        });
        await tx.refreshToken.updateMany({
          where: { userId: { in: userIds } },
          data: { revoked: true }
        });
      }
    });

    // Log update
    request.auditLog = {
      action: 'UPDATE_ROLE_PERMISSIONS',
      resourceType: 'Role',
      resourceId: role.id,
      details: { permissions }
    };

    return {
      status: 'success',
      message: 'Role permissions updated successfully.'
    };
  });

  // @route   GET /api/roles/users
  // @desc    Get list of all users in the tenant
  fastify.get('/users', { preHandler: protect }, async (request, reply) => {
    const db = request.prisma;
    if (!db) {
      throw new AppError('Unauthorized: Database session context missing', 401);
    }

    const users = await db.user.findMany({
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        status: true,
        createdAt: true
      },
      orderBy: { id: 'asc' }
    });

    return {
      status: 'success',
      data: users
    };
  });

  // @route   POST /api/roles/users/:id/assign
  // @desc    Assign a role to a user, enforcing privilege escalation prevention and immediate session/token revocation
  fastify.post('/users/:id/assign', { preHandler: [protect, restrictTo('team', 'manage')] }, async (request, reply) => {
    const db = request.prisma;
    if (!db) {
      throw new AppError('Unauthorized: Database session context missing', 401);
    }

    const userId = parseInt((request.params as any).id, 10);
    const { roleId } = request.body as any;
    const isSuperAdmin = request.user!.role === 'super_admin' || request.user?.roleLevel === 'L0_PLATFORM';
    const tenantId = request.user!.tenantId;

    if (isNaN(userId)) {
      throw new AppError('Invalid User ID.', 400);
    }

    if (!roleId) {
      throw new AppError('Role ID is required.', 400);
    }

    // Blueprint 3.1-ROL-07: Self-role assignment / promotion blocked
    const callerId = request.user!.userId || request.user!.id;
    if (userId === callerId) {
      throw new AppError('Action prohibited: Cannot reassign or modify your own role.', 403);
    }

    // Verify target user exists within tenant scope under PostgreSQL RLS
    const targetUser = await db.user.findFirst({
      where: { id: userId },
      include: {
        UserRole: {
          include: { Role: true }
        }
      }
    });
    if (!targetUser) {
      throw new AppError('User not found.', 404);
    }

    // Verify target role exists within tenant scope or is system role
    const targetRole = await db.role.findFirst({
      where: { id: roleId }
    });
    if (!targetRole) {
      throw new AppError('Role not found or outside tenant scope.', 404);
    }

    // Blueprint 3.1-ROL-03: Tenant boundary check for role
    if (!isSuperAdmin && targetRole.tenantId && targetRole.tenantId !== tenantId) {
      throw new AppError('Role not found or outside tenant scope.', 404);
    }

    // Blueprint 3.1-ROL-07: Privilege Escalation Prevention
    const callerLevel = request.user?.roleLevel || (request.user?.role === 'super_admin' ? 'L0_PLATFORM' : 'L4_AGENT');
    const callerRank = ROLE_LEVEL_RANK[callerLevel] ?? 4;

    if (!isSuperAdmin) {
      // 1. Cannot modify target user who already has equal or higher rank than caller
      const currentTargetRoleLevel = targetUser.UserRole?.[0]?.Role?.level || 'L4_AGENT';
      const currentTargetRank = ROLE_LEVEL_RANK[currentTargetRoleLevel] ?? 4;
      if (currentTargetRank <= callerRank) {
        throw new AppError('Access denied: Cannot reassign roles for users with equal or higher role level than your own.', 403);
      }

      // 2. Cannot assign role with equal or higher rank than caller
      const requestedRoleRank = ROLE_LEVEL_RANK[targetRole.level] ?? 4;
      if (requestedRoleRank <= callerRank || targetRole.level === 'L0_PLATFORM' || targetRole.level === 'L1_GROUP' || targetRole.name === 'super_admin') {
        throw new AppError('Privilege escalation prohibited: Cannot assign a role with equal or higher level than your own.', 403);
      }
    }

    // Atomic transaction: reassign role and immediately invalidate active sessions and refresh tokens (Blueprint 3.2-AUT-15 & 14.1-10)
    await db.$scopedTransaction(async (tx: any) => {
      // 1. Delete existing roles
      await tx.userRole.deleteMany({
        where: { userId }
      });

      // 2. Assign new user role mapping
      await tx.userRole.create({
        data: {
          userId,
          roleId,
          tenantId: targetUser.tenantId
        }
      });

      // 3. Update legacy User.role column for backward compatibility
      await tx.user.update({
        where: { id: userId },
        data: {
          role: targetRole.name,
          updatedAt: new Date()
        }
      });

      // 4. Atomically invalidate active user sessions and refresh tokens so changes take effect immediately
      await tx.userSession.updateMany({
        where: { userId },
        data: { isActive: false }
      });
      await tx.refreshToken.updateMany({
        where: { userId },
        data: { revoked: true }
      });
    });

    // Log assignment
    request.auditLog = {
      action: 'ASSIGN_ROLE',
      resourceType: 'User',
      resourceId: userId.toString(),
      details: { roleId, roleName: targetRole.name, targetLevel: targetRole.level }
    };

    return {
      status: 'success',
      message: `Role '${targetRole.name}' assigned to user successfully.`
    };
  });
}
