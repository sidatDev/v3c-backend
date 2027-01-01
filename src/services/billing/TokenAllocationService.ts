import prisma from '../../lib/prisma';

export const TOKEN_ALLOCATION_CONFIG_KEY = 'ai_token_allocation';

export interface TenantTokenAllocation {
  textTokenLimit: number | null;
  voiceTokenLimit: number | null;
  updatedAt?: string;
}

export interface ModeTokenStatus {
  used: number;
  limit: number | null;
  remaining: number | null;
  percent: number;
  depleted: boolean;
}

export interface TenantTokenStatus {
  tenantId: string;
  text: ModeTokenStatus;
  voice: ModeTokenStatus;
}

function normalizeLimit(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.floor(num);
}

function computeModeStatus(used: number, limit: number | null): ModeTokenStatus {
  if (limit === null) {
    return {
      used,
      limit: null,
      remaining: null,
      percent: 0,
      depleted: false,
    };
  }
  const safeLimit = Math.max(0, limit);
  const remaining = Math.max(0, safeLimit - used);
  const percent = safeLimit === 0 ? 100 : Math.min(100, (used / safeLimit) * 100);
  const depleted = used >= safeLimit;
  return {
    used,
    limit: safeLimit,
    remaining,
    percent,
    depleted,
  };
}

export class TokenAllocationService {
  /**
   * Read per-tenant separate Text & Voice token limits from Configuration table.
   */
  static async getAllocation(tenantId: string): Promise<TenantTokenAllocation> {
    if (!tenantId) return { textTokenLimit: null, voiceTokenLimit: null };

    const row = await prisma.configuration.findFirst({
      where: {
        tenantId,
        key: TOKEN_ALLOCATION_CONFIG_KEY,
      },
      orderBy: { updatedAt: 'desc' },
    });

    if (!row?.value) {
      return { textTokenLimit: null, voiceTokenLimit: null };
    }

    try {
      const parsed = JSON.parse(row.value);
      return {
        textTokenLimit: normalizeLimit(parsed.textTokenLimit),
        voiceTokenLimit: normalizeLimit(parsed.voiceTokenLimit),
        updatedAt: parsed.updatedAt,
      };
    } catch {
      return { textTokenLimit: null, voiceTokenLimit: null };
    }
  }

  /**
   * Save per-tenant separate Text & Voice token limits in Configuration table.
   */
  static async setAllocation(
    tenantId: string,
    input: { textTokenLimit?: number | null; voiceTokenLimit?: number | null }
  ): Promise<TenantTokenAllocation> {
    const existing = await prisma.configuration.findFirst({
      where: {
        tenantId,
        key: TOKEN_ALLOCATION_CONFIG_KEY,
      },
      orderBy: { updatedAt: 'desc' },
    });

    const payload: TenantTokenAllocation = {
      textTokenLimit: normalizeLimit(input.textTokenLimit),
      voiceTokenLimit: normalizeLimit(input.voiceTokenLimit),
      updatedAt: new Date().toISOString(),
    };

    if (existing) {
      await prisma.configuration.update({
        where: { id: existing.id },
        data: {
          value: JSON.stringify(payload),
          updatedAt: new Date(),
        },
      });
    } else {
      await prisma.configuration.create({
        data: {
          tenantId,
          key: TOKEN_ALLOCATION_CONFIG_KEY,
          value: JSON.stringify(payload),
          updatedAt: new Date(),
        },
      });
    }

    return payload;
  }

  /**
   * Add tokens like a mobile top-up (increments existing limit and logs a TokenTopup ledger row).
   */
  static async topUpAllocation(
    tenantId: string,
    input: {
      textTokens?: number;
      voiceTokens?: number;
      note?: string;
      allocatedBy?: string;
    }
  ): Promise<TenantTokenAllocation> {
    const addText = Math.max(0, Math.floor(Number(input.textTokens || 0) || 0));
    const addVoice = Math.max(0, Math.floor(Number(input.voiceTokens || 0) || 0));

    const current = await this.getAllocation(tenantId);
    const nextText = addText > 0 ? (current.textTokenLimit ?? 0) + addText : current.textTokenLimit;
    const nextVoice = addVoice > 0 ? (current.voiceTokenLimit ?? 0) + addVoice : current.voiceTokenLimit;

    if (addText > 0 || addVoice > 0) {
      await prisma.$executeRawUnsafe(
        `INSERT INTO "TokenTopup" ("tenantId", "textTokens", "voiceTokens", "note", "allocatedBy", "createdAt")
         VALUES ($1, $2, $3, $4, $5, NOW())`,
        tenantId,
        addText,
        addVoice,
        input.note?.trim() || null,
        input.allocatedBy || 'admin@example.com'
      );
    }

    return this.setAllocation(tenantId, {
      textTokenLimit: nextText,
      voiceTokenLimit: nextVoice,
    });
  }

  /**
   * Get chronological top-up history (latest first) for a tenant.
   */
  static async getTopupHistory(tenantId: string): Promise<
    Array<{
      id: number;
      tenantId: string;
      textTokens: number;
      voiceTokens: number;
      note: string | null;
      allocatedBy: string | null;
      createdAt: string;
    }>
  > {
    if (!tenantId) return [];
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT id, "tenantId", "textTokens", "voiceTokens", note, "allocatedBy", "createdAt"
       FROM "TokenTopup"
       WHERE "tenantId" = $1
       ORDER BY "createdAt" DESC, id DESC
       LIMIT 100`,
      tenantId
    );
    return rows.map((r) => ({
      id: Number(r.id),
      tenantId: r.tenantId,
      textTokens: Number(r.textTokens || 0),
      voiceTokens: Number(r.voiceTokens || 0),
      note: r.note || null,
      allocatedBy: r.allocatedBy || null,
      createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
    }));
  }

  /**
   * Sum real consumed tokens per mode ('chat' vs 'voice') from AiLog table.
   */
  static async getUsageByMode(tenantId: string): Promise<{ textUsed: number; voiceUsed: number }> {
    if (!tenantId) return { textUsed: 0, voiceUsed: 0 };

    const groups = await prisma.aiLog.groupBy({
      by: ['mode'],
      where: { tenantId },
      _sum: {
        promptTokens: true,
        completionTokens: true,
      },
    });

    let textUsed = 0;
    let voiceUsed = 0;

    for (const g of groups) {
      const total = Number(g._sum.promptTokens || 0) + Number(g._sum.completionTokens || 0);
      if (g.mode === 'voice') {
        voiceUsed += total;
      } else {
        textUsed += total;
      }
    }

    return { textUsed, voiceUsed };
  }

  /**
   * Combined live status for a single tenant.
   */
  static async getTenantTokenStatus(tenantId: string): Promise<TenantTokenStatus> {
    const [allocation, usage] = await Promise.all([
      this.getAllocation(tenantId),
      this.getUsageByMode(tenantId),
    ]);

    return {
      tenantId,
      text: computeModeStatus(usage.textUsed, allocation.textTokenLimit),
      voice: computeModeStatus(usage.voiceUsed, allocation.voiceTokenLimit),
    };
  }

  /**
   * Bulk status map for all tenants (used by admin@example.com /all-accounts page).
   */
  static async getAllTenantsTokenMap(): Promise<Map<string, TenantTokenStatus>> {
    const [configs, groups] = await Promise.all([
      prisma.configuration.findMany({
        where: {
          key: TOKEN_ALLOCATION_CONFIG_KEY,
          tenantId: { not: null },
        },
      }),
      prisma.aiLog.groupBy({
        by: ['tenantId', 'mode'],
        _sum: {
          promptTokens: true,
          completionTokens: true,
        },
      }),
    ]);

    const allocMap = new Map<string, TenantTokenAllocation>();
    for (const row of configs) {
      if (!row.tenantId || !row.value) continue;
      try {
        const parsed = JSON.parse(row.value);
        allocMap.set(row.tenantId, {
          textTokenLimit: normalizeLimit(parsed.textTokenLimit),
          voiceTokenLimit: normalizeLimit(parsed.voiceTokenLimit),
          updatedAt: parsed.updatedAt,
        });
      } catch {
        // ignore malformed json
      }
    }

    const usageMap = new Map<string, { textUsed: number; voiceUsed: number }>();
    for (const g of groups) {
      if (!g.tenantId) continue;
      const cur = usageMap.get(g.tenantId) || { textUsed: 0, voiceUsed: 0 };
      const total = Number(g._sum.promptTokens || 0) + Number(g._sum.completionTokens || 0);
      if (g.mode === 'voice') {
        cur.voiceUsed += total;
      } else {
        cur.textUsed += total;
      }
      usageMap.set(g.tenantId, cur);
    }

    const allIds = new Set<string>([...allocMap.keys(), ...usageMap.keys()]);
    const result = new Map<string, TenantTokenStatus>();
    for (const id of allIds) {
      const alloc = allocMap.get(id) || { textTokenLimit: null, voiceTokenLimit: null };
      const usage = usageMap.get(id) || { textUsed: 0, voiceUsed: 0 };
      result.set(id, {
        tenantId: id,
        text: computeModeStatus(usage.textUsed, alloc.textTokenLimit),
        voice: computeModeStatus(usage.voiceUsed, alloc.voiceTokenLimit),
      });
    }

    return result;
  }

  /**
   * Check whether a tenant has exhausted its allocated limit for a specific mode.
   */
  static async isModeQuotaDepleted(
    tenantId: string,
    mode: 'chat' | 'voice'
  ): Promise<ModeTokenStatus> {
    const status = await this.getTenantTokenStatus(tenantId);
    return mode === 'voice' ? status.voice : status.text;
  }
}
