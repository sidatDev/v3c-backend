import { FastifyRequest, FastifyReply } from 'fastify';
import { AppError } from './error';
import { Resource, Action } from '../constants/permissions';

export const ROLE_LEVEL_RANK: Record<string, number> = {
  'L0_PLATFORM': 0,
  'L1_GROUP': 1,
  'L2_COMPANY': 2,
  'L3_DEPARTMENT': 3,
  'L4_AGENT': 4,
};

/**
 * Enforces resource-level permission gating (e.g. 'team:manage', 'conversations:view').
 * L0_PLATFORM and super_admin bypass granular permission checks.
 */
export const restrictTo = (resource: Resource, action: Action) => {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) {
      throw new AppError('You are not authenticated.', 401);
    }

    const { role, roleLevel, permissions = [] } = request.user;

    // Platform Super Admins always have full unrestricted access
    if (role === 'super_admin' || roleLevel === 'L0_PLATFORM') {
      return;
    }

    // Check if user has specific permission, manage permission, or wildcard
    const targetPerm = `${resource}:${action}`;
    const managePerm = `${resource}:manage`;
    const hasPermission =
      permissions.includes('all') ||
      permissions.includes('*') ||
      permissions.includes(targetPerm) ||
      permissions.includes(managePerm);

    if (!hasPermission) {
      throw new AppError(`You do not have permission to perform this action (${resource}:${action}).`, 403);
    }
  };
};

/**
 * Enforces hierarchy-level gating (e.g. restrictToLevel('L0_PLATFORM', 'L1_GROUP')).
 */
export const restrictToLevel = (...allowedLevels: string[]) => {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.user) {
      throw new AppError('You are not authenticated.', 401);
    }

    const userLevel = request.user.roleLevel || (request.user.role === 'super_admin' ? 'L0_PLATFORM' : 'L4_AGENT');

    // Super admins always satisfy L0
    if ((request.user.role === 'super_admin' || userLevel === 'L0_PLATFORM') && allowedLevels.includes('L0_PLATFORM')) {
      return;
    }

    if (!allowedLevels.includes(userLevel)) {
      throw new AppError(`Access denied: Requires one of [${allowedLevels.join(', ')}] role privilege.`, 403);
    }
  };
};
