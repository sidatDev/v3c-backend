import { FastifyInstance, FastifyPluginOptions } from 'fastify';
import bcrypt from 'bcrypt';
import { prismaAuth } from '../lib/prisma';
import { protect } from '../middleware/auth';
import { restrictTo, ROLE_LEVEL_RANK } from '../middleware/rbac';
import { AppError } from '../middleware/error';
import { applyTenantScope } from '../utils/tenantScope';

export default async function teamRoutes(fastify: FastifyInstance, options: FastifyPluginOptions) {

  // @route   GET /api/team
  // @desc    Get list of team members in tenant
  fastify.get('/', { preHandler: [protect, restrictTo('team', 'view')] }, async (request, reply) => {
    const db = request.prisma;
    if (!db) {
      throw new AppError('Unauthorized: Database session context missing', 401);
    }

    const pageParam = (request.query as any).page;
    const limitParam = (request.query as any).limit;
    
    const where = applyTenantScope({}, request.user);

    if (pageParam !== undefined || limitParam !== undefined) {
      const page = Math.max(1, parseInt(pageParam) || 1);
      const limit = Math.max(1, Math.min(100, parseInt(limitParam) || 10));
      const skip = (page - 1) * limit;

      const [total, users] = await Promise.all([
        db.user.count({ where }),
        db.user.findMany({
          where,
          skip,
          take: limit,
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            role: true,
            status: true,
            image: true,
            lastLogin: true,
            createdAt: true,
            domainId: true,
            UserRole: {
              include: {
                Role: true
              }
            }
          },
          orderBy: { createdAt: 'desc' }
        })
      ]);

      const formatted = users.map((u: any) => ({
        id: u.id,
        name: u.name,
        email: u.email,
        phone: u.phone,
        status: u.status,
        image: u.image,
        lastLogin: u.lastLogin,
        createdAt: u.createdAt,
        roleName: u.UserRole[0]?.Role.name || u.role,
        roleId: u.UserRole[0]?.roleId || null,
        domainId: u.domainId || null
      }));

      return {
        status: 'success',
        data: formatted,
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit)
        }
      };
    }

    const users = await db.user.findMany({
      where,
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        status: true,
        image: true,
        lastLogin: true,
        createdAt: true,
        domainId: true,
        UserRole: {
          include: {
            Role: true
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    const formatted = users.map((u: any) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      phone: u.phone,
      status: u.status,
      image: u.image,
      lastLogin: u.lastLogin,
      createdAt: u.createdAt,
      roleName: u.UserRole[0]?.Role.name || u.role,
      roleId: u.UserRole[0]?.roleId || null,
      domainId: u.domainId || null
    }));

    return { status: 'success', data: formatted };
  });

  // @route   POST /api/team
  // @desc    Invite / Add a new team member
  fastify.post('/', { preHandler: [protect, restrictTo('team', 'manage')] }, async (request, reply) => {
    const db = request.prisma;
    if (!db) {
      throw new AppError('Unauthorized: Database session context missing', 401);
    }

    const tenantId = request.user!.tenantId;
    if (!tenantId) {
      throw new AppError('Tenant ID missing from authenticated user session', 400);
    }

    const isSuperAdmin = request.user!.role === 'super_admin' || request.user?.roleLevel === 'L0_PLATFORM';
    const { name, email, password, roleId, phone, domainId } = request.body as any;

    if (!name || !email) {
      throw new AppError('Name and email are required.', 400);
    }

    // Platform-wide credential uniqueness check using least-privileged prismaAuth (SELECT on User only)
    // Generic response avoids leaking tenant association or membership
    const existingUser = await prismaAuth.user.findUnique({
      where: { email },
      select: { id: true }
    });
    if (existingUser) {
      throw new AppError('A user with this email already exists.', 400);
    }

    const defaultPassword = password || 'V3cTeamUser2026!';
    const hashedPassword = await bcrypt.hash(defaultPassword, 10);

    // Verify assigned role if provided and enforce strict privilege escalation prevention
    let targetRole: any = null;
    if (roleId) {
      targetRole = await db.role.findUnique({
        where: { id: roleId }
      });
      if (!targetRole) {
        throw new AppError('Role not found.', 404);
      }

      if (!isSuperAdmin) {
        // Enforce tenant boundary
        if (targetRole.tenantId && targetRole.tenantId !== tenantId) {
          throw new AppError('Role not found or outside tenant scope.', 404);
        }

        const userLevel = request.user?.roleLevel || (request.user?.role === 'super_admin' ? 'L0_PLATFORM' : 'L4_AGENT');
        const userRank = ROLE_LEVEL_RANK[userLevel] ?? 4;
        const targetRank = ROLE_LEVEL_RANK[targetRole.level] ?? 4;

        // Block privilege escalation: cannot assign equal or higher role, and cannot assign L0 or L1
        if (targetRank <= userRank || targetRole.level === 'L0_PLATFORM' || targetRole.level === 'L1_GROUP' || targetRole.name === 'super_admin') {
          throw new AppError('Privilege escalation prohibited: Cannot assign a role with equal or higher level than your own.', 403);
        }
      }
    }

    const roleName = targetRole?.name || 'member';

    // Atomic creation under scoped RLS transaction
    const newUser = await db.$scopedTransaction(async (tx: any) => {
      const user = await tx.user.create({
        data: {
          name,
          email,
          password: hashedPassword,
          phone: phone || null,
          role: roleName,
          status: 'active',
          tenantId: tenantId,
          domainId: domainId ? parseInt(domainId, 10) : null,
          updatedAt: new Date()
        }
      });

      // Create TeamMember mapping record
      await tx.teamMember.create({
        data: {
          userId: user.id,
          role: roleName,
          status: 'active',
          tenantId: tenantId,
          domainId: domainId ? parseInt(domainId, 10) : null,
          updatedAt: new Date()
        }
      });

      // Bind UserRole if roleId provided
      if (targetRole) {
        await tx.userRole.create({
          data: {
            userId: user.id,
            roleId: targetRole.id,
            tenantId: tenantId
          }
        });
      }

      return user;
    });

    request.auditLog = {
      action: 'INVITE_TEAM_MEMBER',
      resourceType: 'User',
      resourceId: newUser.id.toString(),
      details: { email, role: roleName }
    };

    reply.status(201);
    return {
      status: 'success',
      data: {
        id: newUser.id,
        name: newUser.name,
        email: newUser.email,
        role: roleName,
        status: newUser.status
      }
    };
  });

  // @route   PUT /api/team/:id
  // @desc    Update team member (role or status)
  fastify.put('/:id', { preHandler: [protect, restrictTo('team', 'manage')] }, async (request, reply) => {
    const db = request.prisma;
    if (!db) {
      throw new AppError('Unauthorized: Database session context missing', 401);
    }

    const isSuperAdmin = request.user!.role === 'super_admin' || request.user?.roleLevel === 'L0_PLATFORM';
    const userId = parseInt((request.params as any).id);
    const { name, phone, roleId, status, domainId } = request.body as any;

    if (isNaN(userId)) throw new AppError('Invalid User ID', 400);

    const callerId = request.user!.userId || request.user!.id;
    if (userId === callerId) {
      throw new AppError('Privilege escalation prohibited: Cannot modify your own role or account status.', 403);
    }

    const user = await db.user.findFirst({
      where: applyTenantScope({ id: userId }, request.user),
      include: {
        UserRole: {
          include: { Role: true }
        }
      }
    });
    if (!user) {
      throw new AppError('Team member not found', 404);
    }

    const userLevel = request.user?.roleLevel || (request.user?.role === 'super_admin' ? 'L0_PLATFORM' : 'L4_AGENT');
    const userRank = ROLE_LEVEL_RANK[userLevel] ?? 4;

    // Check if target user has equal or higher rank than caller
    if (!isSuperAdmin) {
      const targetUserRoleLevel = user.UserRole?.[0]?.Role?.level || 'L4_AGENT';
      const targetUserRank = ROLE_LEVEL_RANK[targetUserRoleLevel] ?? 4;
      if (targetUserRank <= userRank) {
        throw new AppError('Access denied: Cannot modify users with equal or higher role level.', 403);
      }
    }

    let roleName = user.role;
    let roleChanged = false;
    let targetRole: any = null;

    if (roleId) {
      targetRole = await db.role.findUnique({
        where: { id: roleId }
      });
      if (!targetRole) {
        throw new AppError('Role not found.', 404);
      }

      if (!isSuperAdmin) {
        if (targetRole.tenantId && targetRole.tenantId !== user.tenantId) {
          throw new AppError('Role not found or outside tenant scope.', 404);
        }

        const targetRank = ROLE_LEVEL_RANK[targetRole.level] ?? 4;
        if (targetRank <= userRank || targetRole.level === 'L0_PLATFORM' || targetRole.level === 'L1_GROUP' || targetRole.name === 'super_admin') {
          throw new AppError('Privilege escalation prohibited: Cannot assign a role with equal or higher level than your own.', 403);
        }
      }

      roleName = targetRole.name;
      roleChanged = true;
    }

    // Atomic transaction for role reassignment, user update, and immediate session invalidation
    const updated = await db.$scopedTransaction(async (tx: any) => {
      if (roleChanged && targetRole) {
        await tx.userRole.deleteMany({ where: { userId } });
        await tx.userRole.create({
          data: {
            userId,
            roleId: targetRole.id,
            tenantId: user.tenantId
          }
        });
      }

      const u = await tx.user.update({
        where: { id: userId },
        data: {
          name: name || user.name,
          phone: phone !== undefined ? phone : user.phone,
          role: roleName,
          status: status || user.status,
          domainId: domainId !== undefined ? (domainId ? parseInt(domainId, 10) : null) : user.domainId,
          updatedAt: new Date()
        }
      });

      // Invalidate active sessions immediately upon role change or account status change (demotion / suspension)
      if (roleChanged || (status && status !== user.status)) {
        await tx.userSession.updateMany({
          where: { userId },
          data: { isActive: false }
        });
        await tx.refreshToken.updateMany({
          where: { userId },
          data: { revoked: true }
        });
      }

      return u;
    });

    return { status: 'success', data: updated };
  });

  // @route   DELETE /api/team/:id
  // @desc    Remove / Disable a team member
  fastify.delete('/:id', { preHandler: [protect, restrictTo('team', 'manage')] }, async (request, reply) => {
    const db = request.prisma;
    if (!db) {
      throw new AppError('Unauthorized: Database session context missing', 401);
    }

    const userId = parseInt((request.params as any).id);

    if (isNaN(userId)) throw new AppError('Invalid User ID', 400);

    const callerId = request.user!.userId || request.user!.id;
    if (userId === callerId) {
      throw new AppError('Action prohibited: Cannot disable your own account.', 403);
    }

    const user = await db.user.findFirst({
      where: applyTenantScope({ id: userId }, request.user)
    });
    if (!user) {
      throw new AppError('Team member not found', 404);
    }

    // Disable account and invalidate all active sessions immediately inside scoped transaction
    await db.$scopedTransaction(async (tx: any) => {
      await tx.user.update({
        where: { id: userId },
        data: { status: 'disabled', updatedAt: new Date() }
      });

      await tx.userSession.updateMany({
        where: { userId },
        data: { isActive: false }
      });
      await tx.refreshToken.updateMany({
        where: { userId },
        data: { revoked: true }
      });
    });

    return { status: 'success', message: 'Team member disabled and sessions revoked successfully.' };
  });
}
