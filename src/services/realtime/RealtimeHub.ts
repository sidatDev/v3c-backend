/**
 * RealtimeHub.ts
 * Tenant-scoped WebSocket broadcast hub for Phase 4 Live Human Takeover,
 * Escalation Alerts, Silent-Listener Updates, and CSAT notifications.
 * Enforces department and agent isolation on real-time subscriptions.
 */

import WebSocket from 'ws';

export type RealtimeEventType =
  | 'escalation_created'
  | 'session_takeover'
  | 'session_handback'
  | 'new_message'
  | 'csat_submitted';

export interface RealtimeEventMessage {
  event: RealtimeEventType;
  tenantId: string;
  timestamp: string;
  payload: Record<string, any>;
}

export interface ClientMetadata {
  socket: WebSocket;
  userId?: number;
  roleLevel?: string;
  departmentId?: string | null;
}

export class RealtimeHub {
  private static clients = new Map<string, Set<ClientMetadata>>();

  /**
   * Registers an active WebSocket connection under a tenantId with optional user context.
   */
  static registerClient(
    tenantId: string,
    socket: WebSocket,
    metadata?: { userId?: number; roleLevel?: string; departmentId?: string | null }
  ): void {
    if (!tenantId) return;

    let tenantSet = this.clients.get(tenantId);
    if (!tenantSet) {
      tenantSet = new Set<ClientMetadata>();
      this.clients.set(tenantId, tenantSet);
    }

    const clientEntry: ClientMetadata = {
      socket,
      userId: metadata?.userId,
      roleLevel: metadata?.roleLevel,
      departmentId: metadata?.departmentId,
    };

    tenantSet.add(clientEntry);

    const cleanup = () => {
      const currentSet = this.clients.get(tenantId);
      if (currentSet) {
        currentSet.delete(clientEntry);
        if (currentSet.size === 0) {
          this.clients.delete(tenantId);
        }
      }
    };

    socket.on('close', cleanup);
    socket.on('error', cleanup);

    // Send initial connection ack
    try {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(
          JSON.stringify({
            event: 'connected',
            tenantId,
            timestamp: new Date().toISOString(),
            payload: { message: 'Connected to V3C Realtime Hub' },
          })
        );
      }
    } catch (_) {
      // Ignore send errors on initial handshake
    }
  }

  /**
   * Broadcasts an event to connected clients for a specific tenant,
   * enforcing role, department, and assigned-agent filtering.
   */
  static broadcast(
    tenantId: string,
    event: RealtimeEventType,
    payload: Record<string, any>
  ): void {
    if (!tenantId) return;

    const tenantSet = this.clients.get(tenantId);
    if (!tenantSet || tenantSet.size === 0) return;

    const message: RealtimeEventMessage = {
      event,
      tenantId,
      timestamp: new Date().toISOString(),
      payload,
    };

    const raw = JSON.stringify(message);

    for (const client of tenantSet) {
      try {
        if (client.socket.readyState !== WebSocket.OPEN) continue;

        // 1. Agent isolation: L4 agent only receives events for sessions assigned to them
        if (client.roleLevel === 'L4_AGENT') {
          if (
            payload.assignedUserId !== undefined &&
            payload.assignedUserId !== client.userId
          ) {
            continue;
          }
          if (
            payload.agentId !== undefined &&
            payload.agentId !== client.userId
          ) {
            continue;
          }
        }

        // 2. Department isolation: L3 manager only receives events for their department
        if (client.roleLevel === 'L3_DEPARTMENT') {
          if (
            payload.departmentId &&
            client.departmentId &&
            payload.departmentId !== client.departmentId
          ) {
            continue;
          }
        }

        client.socket.send(raw);
      } catch (err) {
        console.warn(`[RealtimeHub] Failed to send ${event} to client:`, err);
      }
    }
  }

  /**
   * Returns number of connected clients for a tenant (for diagnostics/testing).
   */
  static getClientCount(tenantId: string): number {
    return this.clients.get(tenantId)?.size ?? 0;
  }
}

export default RealtimeHub;
