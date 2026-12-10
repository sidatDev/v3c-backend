import { ScopedPrismaClient } from '../../lib/prismaScoped';
import { openai } from '../../utils/openai';
import { StructuredLogger } from '../logger/StructuredLogger';
import { RealtimeHub } from '../realtime/RealtimeHub';

export interface MessageRecord {
  sender: 'visitor' | 'ai' | 'user' | 'assistant' | 'human_agent';
  message: string;
  createdAt?: Date;
}

export interface SaveMessageParams {
  tenantId?: string;
  agentId: string;
  sessionId?: number | null;
  visitorId?: number | null;
  leadId?: number | null;
  interestedClientId?: number | null;
  sender: 'visitor' | 'ai' | 'human_agent';
  message: string;
}

// In-memory cache for session rolling summaries to avoid re-summarizing on every turn
const sessionSummaryCache = new Map<number, { summary: string; messageCount: number }>();

export class ConversationService {
  /**
   * Load recent messages and summary for a session under verified RLS context
   */
  static async getSessionContext(
    dbClient: ScopedPrismaClient,
    sessionId: number,
    tenantId?: string,
    limit: number = 8
  ): Promise<{
    recentMessages: MessageRecord[];
    summary: string | undefined;
    dbSession: any;
    leadId: number | null;
    interestedClientId: number | null;
  }> {
    if (!dbClient || typeof (dbClient as any).$transaction !== 'function') {
      throw new Error('Unauthorized: Validated database context (ScopedPrismaClient) is required');
    }

    const dbSession = await dbClient.visitorSession.findFirst({
      where: { id: sessionId }
    });

    if (!dbSession) {
      return { recentMessages: [], summary: undefined, dbSession: null, leadId: null, interestedClientId: null };
    }

    // Find or create lead for tracking
    let lead = await dbClient.lead.findFirst({
      where: { visitorSessionId: dbSession.id }
    });

    if (!lead && dbSession.aiAgentId) {
      try {
        lead = await dbClient.lead.create({
          data: {
            name: 'Visitor Lead',
            tenantId: dbSession.tenantId || tenantId || '',
            aiAgentId: dbSession.aiAgentId,
            visitorId: dbSession.visitorId,
            visitorSessionId: dbSession.id,
            status: 'new',
            updatedAt: new Date()
          }
        });
      } catch (err: any) {
        StructuredLogger.warn('[ConversationService] Lead auto-creation warning', { error: err?.message });
      }
    }

    // Locate linked InterestedClient if one exists for this session
    const interestedClient = await dbClient.interestedClient.findFirst({
      where: { visitorSessionId: dbSession.id },
      orderBy: { createdAt: 'desc' },
      select: { id: true }
    });

    const conversations = await dbClient.conversation.findMany({
      where: { visitorSessionId: dbSession.id },
      orderBy: { createdAt: 'desc' },
      take: limit + 6 // fetch extra to detect if summarization needed
    });

    // Reverse to get chronological order
    conversations.reverse();

    let recentMessages: MessageRecord[] = [];
    let summary: string | undefined = undefined;

    if (conversations.length > limit) {
      const olderMessages = conversations.slice(0, conversations.length - limit);
      recentMessages = conversations.slice(conversations.length - limit).map((c: any) => ({
        sender: c.sender as any,
        message: c.message,
        createdAt: c.createdAt
      }));

      // Token optimization: check cache first; re-summarize only if >= 6 new messages accumulated
      const cached = sessionSummaryCache.get(sessionId);
      if (cached && (conversations.length - cached.messageCount < 6)) {
        summary = cached.summary;
      } else {
        summary = await this.summarizeMessages(olderMessages);
        if (summary) {
          sessionSummaryCache.set(sessionId, { summary, messageCount: conversations.length });
        }
      }
    } else {
      recentMessages = conversations.map((c: any) => ({
        sender: c.sender as any,
        message: c.message,
        createdAt: c.createdAt
      }));
    }

    return {
      recentMessages,
      summary,
      dbSession,
      leadId: lead ? lead.id : null,
      interestedClientId: interestedClient ? interestedClient.id : null
    };
  }

  /**
   * Save a message (visitor, AI, or human_agent) to DB under verified RLS context
   */
  static async saveMessage(
    dbClient: ScopedPrismaClient,
    params: SaveMessageParams
  ): Promise<void> {
    if (!dbClient || typeof (dbClient as any).$transaction !== 'function') {
      throw new Error('Unauthorized: Validated database context (ScopedPrismaClient) is required');
    }

    const { tenantId, agentId, sessionId, visitorId, sender, message } = params;

    if (!sessionId) return;

    const dbSession = await dbClient.visitorSession.findFirst({
      where: { id: sessionId },
      select: { id: true, tenantId: true }
    });

    if (!dbSession) {
      throw new Error(`Unauthorized or session not found for session ID ${sessionId}`);
    }

    const resolvedTenantId = dbSession.tenantId || tenantId || '';

    let activeLeadId = params.leadId || null;
    if (!activeLeadId) {
      const existingLead = await dbClient.lead.findFirst({
        where: { visitorSessionId: sessionId },
        select: { id: true }
      });
      if (existingLead) {
        activeLeadId = existingLead.id;
      } else {
        try {
          const autoLead = await dbClient.lead.create({
            data: {
              name: 'Visitor Lead',
              tenantId: resolvedTenantId,
              aiAgentId: agentId,
              visitorId: visitorId || null,
              visitorSessionId: sessionId,
              status: 'new',
              updatedAt: new Date()
            }
          });
          activeLeadId = autoLead.id;
        } catch (_) {}
      }
    }

    if (!activeLeadId) return;

    let targetClientId = params.interestedClientId || null;
    if (!targetClientId) {
      const client = await dbClient.interestedClient.findFirst({
        where: { visitorSessionId: sessionId },
        orderBy: { createdAt: 'desc' },
        select: { id: true }
      });
      if (client) {
        targetClientId = client.id;
      }
    }

    try {
      const savedMsg = await dbClient.conversation.create({
        data: {
          tenantId: resolvedTenantId,
          aiAgentId: agentId,
          visitorId: visitorId || null,
          visitorSessionId: sessionId,
          sender,
          message: message.trim(),
          leadId: activeLeadId,
          interestedClientId: targetClientId
        }
      });
      RealtimeHub.broadcast(resolvedTenantId, 'new_message', {
        id: savedMsg.id,
        sessionId,
        sender,
        message: savedMsg.message,
        createdAt: savedMsg.createdAt
      });
    } catch (err: any) {
      StructuredLogger.error('[ConversationService] Failed to save conversation message', {
        tenantId: resolvedTenantId,
        sessionId,
        error: err?.message || err
      });
      throw err;
    }
  }

  /**
   * Generate a concise summary of older conversation turns
   */
  private static async summarizeMessages(messages: any[]): Promise<string | undefined> {
    try {
      const formatted = messages.map(m => `${m.sender.toUpperCase()}: ${m.message}`).join('\n');
      const response = await openai.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: [
          {
            role: 'system',
            content: 'Summarize the following customer service conversation history in 2-3 concise sentences focusing on key facts and user intent.'
          },
          { role: 'user', content: formatted }
        ],
        max_tokens: 200,
        temperature: 0.3
      });

      return response.choices[0]?.message?.content || undefined;
    } catch (err: any) {
      StructuredLogger.warn('[ConversationService] Rolling summary generation failed', { error: err?.message });
      return undefined;
    }
  }
}
