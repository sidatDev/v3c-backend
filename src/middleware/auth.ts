import { FastifyRequest, FastifyReply } from 'fastify';
import { verifyToken, TokenPayload } from '../utils/jwt';
import { prismaAuth, prismaApp } from '../lib/prisma';
import { createScopedPrismaClient } from '../lib/prismaScoped';
import { AppError } from './error';

export const protect = async (request: FastifyRequest, reply: FastifyReply) => {
  let token: string | undefined;

  // 1. Get token from cookies or Authorization header
  if (request.cookies && request.cookies.token) {
    token = request.cookies.token;
  } else if (request.headers.authorization && request.headers.authorization.startsWith('Bearer')) {
    token = request.headers.authorization.split(' ')[1];
  }

  if (!token) {
    throw new AppError('You are not logged in. Please log in to get access.', 401);
  }

  // 2. Verify token signature and expiration
  let decoded: TokenPayload;
  try {
    decoded = verifyToken(token);
  } catch (err) {
    throw new AppError('Invalid or expired token. Please log in again.', 401);
  }

  // 3. Verify session exists and is active in database
  const session = await prismaAuth.userSession.findUnique({
    where: { token },
    include: {
      User: {
        include: {
          Tenant: true,
          UserRole: {
            include: {
              Role: {
                include: {
                  RolePermission: {
                    include: { Permission: true }
                  }
                }
              }
            }
          }
        }
      }
    }
  });

  if (!session || !session.isActive || session.expiresAt < new Date() || session.User?.status !== 'active') {
    // Invalidate session if expired or account inactive
    if (session && session.isActive) {
      await prismaAuth.userSession.update({
        where: { token },
        data: { isActive: false }
      });
    }
    throw new AppError('Session is invalid or account is inactive. Please log in again.', 401);
  }

  // 4. Dynamic Role & Permission Resolution (enforces immediate role demotion & permission updates)
  const userRoles = session.User?.UserRole || [];
  let resolvedLevel: string = 'L4_AGENT';
  let resolvedRoleName: string = session.User?.role || 'member';
  const resolvedPermissions = new Set<string>();

  if (userRoles.some(ur => ur.Role.name === 'super_admin' || ur.Role.level === 'L0_PLATFORM') || session.User?.role === 'super_admin') {
    resolvedLevel = 'L0_PLATFORM';
    resolvedRoleName = 'super_admin';
    resolvedPermissions.add('all');
  } else if (userRoles.some(ur => ur.Role.level === 'L1_GROUP')) {
    resolvedLevel = 'L1_GROUP';
    resolvedRoleName = userRoles.find(ur => ur.Role.level === 'L1_GROUP')?.Role.name || 'group_manager';
  } else if (userRoles.some(ur => ur.Role.name === 'manager' || ur.Role.level === 'L2_COMPANY')) {
    resolvedLevel = 'L2_COMPANY';
    resolvedRoleName = userRoles.find(ur => ur.Role.name === 'manager' || ur.Role.level === 'L2_COMPANY')?.Role.name || 'manager';
  } else if (userRoles.some(ur => ur.Role.level === 'L3_DEPARTMENT')) {
    resolvedLevel = 'L3_DEPARTMENT';
    resolvedRoleName = userRoles.find(ur => ur.Role.level === 'L3_DEPARTMENT')?.Role.name || 'dept_manager';
  } else if (session.User?.role === 'manager' || session.User?.role === 'company_admin' || session.User?.role === 'owner') {
    resolvedLevel = 'L2_COMPANY';
    resolvedRoleName = session.User.role;
  } else if (userRoles.some(ur => ur.Role.level === 'L4_AGENT')) {
    resolvedLevel = 'L4_AGENT';
    resolvedRoleName = userRoles.find(ur => ur.Role.level === 'L4_AGENT')?.Role.name || 'member';
  } else if (userRoles.length > 0) {
    resolvedLevel = userRoles[0].Role.level || 'L4_AGENT';
    resolvedRoleName = userRoles[0].Role.name || 'member';
  }

  // Populate active permissions from RolePermission database records
  for (const ur of userRoles) {
    if (ur.Role && (ur.Role as any).RolePermission) {
      for (const rp of (ur.Role as any).RolePermission) {
        if (rp.Permission) {
          resolvedPermissions.add(`${rp.Permission.resource}:${rp.Permission.action}`);
        }
      }
    }
  }

  // Always enforce live database roles and permissions on user context
  decoded.role = resolvedRoleName;
  decoded.roleLevel = resolvedLevel;
  if (resolvedPermissions.size > 0) {
    decoded.permissions = Array.from(resolvedPermissions);
  } else if (resolvedLevel === 'L0_PLATFORM') {
    decoded.permissions = ['all'];
  }

  // CRITICAL SECURITY HARDENING: Never trust stale or tampered JWT claims.
  // Authoritative identity and tenancy context is derived strictly from verified database records.
  decoded.tenantId = session.User?.tenantId || null;
  decoded.groupId = session.User?.Tenant?.groupId || null;
  decoded.departmentId = session.User?.departmentId || null;
  decoded.userId = session.User?.id || decoded.userId;
  decoded.id = session.User?.id || decoded.userId;
  if (session.User?.email) {
    decoded.email = session.User.email;
  }
  if (session.User?.name) {
    decoded.name = session.User.name;
  }

  // 5. Update session last activity (throttled to once every 2 minutes to prevent connection exhaustion)
  const now = new Date();
  if (!session.lastActivity || (now.getTime() - new Date(session.lastActivity).getTime() > 2 * 60 * 1000)) {
    prismaAuth.userSession.update({
      where: { token },
      data: { lastActivity: now }
    }).catch((err) => {
      // Non-blocking catch to prevent session update failures from failing the user request
      console.warn('[AUTH] Throttled session lastActivity update error:', err?.message || err);
    });
  }

  // 6. Support Group-level (L1) and Platform-level (L0) tenant switching via x-tenant-id header, and prevent spoofing
  const rawRequestedTenant = request.headers['x-tenant-id'];
  const requestedTenantId = (Array.isArray(rawRequestedTenant) ? rawRequestedTenant[0] : rawRequestedTenant)?.trim();

  if (requestedTenantId) {
    if (decoded.roleLevel === 'L0_PLATFORM') {
      const validTenant = await prismaAuth.tenant.findFirst({
        where: { id: requestedTenantId },
        select: { id: true }
      });
      if (!validTenant) {
        throw new AppError('Target tenant not found.', 404);
      }
      decoded.activeTenantId = requestedTenantId;
    } else if (decoded.roleLevel === 'L1_GROUP') {
      if (!decoded.groupId) {
        throw new AppError('Cross-tenant access denied: User group context is missing.', 403);
      }
      const validGroupTenant = await prismaAuth.tenant.findFirst({
        where: { id: requestedTenantId, groupId: decoded.groupId },
        select: { id: true }
      });
      if (!validGroupTenant) {
        throw new AppError('Cross-tenant access denied: Target tenant does not belong to your group.', 403);
      }
      decoded.activeTenantId = requestedTenantId;
    } else {
      // L2_COMPANY, L3_DEPARTMENT, L4_AGENT: strictly restricted to their own tenant
      if (!decoded.tenantId || requestedTenantId !== decoded.tenantId) {
        throw new AppError('Cross-tenant access denied: You do not have permission to access another tenant.', 403);
      }
      decoded.activeTenantId = decoded.tenantId;
    }
  } else {
    decoded.activeTenantId = decoded.tenantId || null;
  }

  // 7. Grant access to protected route and attach user context
  request.user = decoded;

  // 8. Attach Scoped Prisma Client (backed by v3c_app and signed HMAC context)
  request.prisma = createScopedPrismaClient({
    tenantId: decoded.activeTenantId || decoded.tenantId,
    roleLevel: decoded.roleLevel,
    groupId: decoded.groupId,
    departmentId: decoded.departmentId,
    userId: decoded.id || decoded.userId
  }, prismaApp);
};

/**
 * Strict authentication middleware for highly sensitive operations (e.g. Secrets, BYOK, Credentials).
 * Additionally verifies active refresh token validity in the database.
 */
export const protectStrict = async (request: FastifyRequest, reply: FastifyReply) => {
  await protect(request, reply);

  if (request.user && request.user.userId) {
    const activeTokensCount = await prismaAuth.refreshToken.count({
      where: {
        userId: request.user.userId,
        revoked: false,
        expiresAt: { gt: new Date() },
      },
    });

    if (activeTokensCount === 0) {
      throw new AppError('Session expired or revoked. Please log in again.', 401);
    }
  }
};

