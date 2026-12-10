import { RetrievalService, RetrievalResult } from '../ai/RetrievalService';
import { StructuredLogger } from '../logger/StructuredLogger';
import { ScopedPrismaClient, BillingDbContext, createScopedPrismaClient } from '../../lib/prismaScoped';
import { AppError } from '../../middleware/error';

export interface ToolDefinition {
  type: 'function';
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, any>;
    required: string[];
  };
}

export const KNOWLEDGE_TOOLS: ToolDefinition[] = [
  {
    type: 'function',
    name: 'searchKnowledge',
    description: 'Search the official tenant knowledge base to answer specific user questions about products, policies, services, operating hours, contact info, and FAQs.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'The search query or question to retrieve relevant knowledge base information for.'
        }
      },
      required: ['query']
    }
  },
  {
    type: 'function',
    name: 'retrievePolicies',
    description: 'Retrieve company policies, terms, compliance rules, or refund guidelines matching the user query.',
    parameters: {
      type: 'object',
      properties: {
        topic: {
          type: 'string',
          description: 'The specific policy topic, rule, or compliance item to search for.'
        }
      },
      required: ['topic']
    }
  }
];

export class KnowledgeTools {
  /**
   * Execute a tool call by name with verified RLS database context
   */
  static async executeTool(
    name: string,
    args: any,
    tenantId: string,
    db?: ScopedPrismaClient | BillingDbContext | any
  ): Promise<{ resultText: string; sources: any[] }> {
    if (!tenantId || typeof tenantId !== 'string' || !tenantId.trim()) {
      throw new AppError('Tenant context is required for KnowledgeTools', 400);
    }

    const scopedDb = db || createScopedPrismaClient({ tenantId, roleLevel: 'PUBLIC_WIDGET' });
    const clientTenantId = scopedDb.tenantId || scopedDb.rlsContext?.tenantId;
    if (clientTenantId && clientTenantId !== tenantId) {
      throw new AppError('Cross-tenant database access denied in KnowledgeTools', 403);
    }

    const startTime = Date.now();

    if (name === 'searchKnowledge' || name === 'retrievePolicies') {
      const query = args?.query || args?.topic || '';
      if (!query || query.trim() === '') {
        return { resultText: `No query provided for ${name}.`, sources: [] };
      }

      const agent = await scopedDb.agent.findFirst({
        where: { tenantId, isActive: true },
        orderBy: { updatedAt: 'desc' },
        include: { RetrievalConfig: true }
      });
      const threshold = agent?.RetrievalConfig?.similarityThreshold ?? 0.3;
      const retrieval: RetrievalResult = await RetrievalService.search(tenantId, query, 5, threshold, 1000, null, scopedDb);
      const latencyMs = Date.now() - startTime;

      console.log(`\n======================================`);
      console.log(`[TOOL CALL] Query: "${query}"`);
      console.log(`↓`);
      console.log(`Embedding generated?: YES`);
      console.log(`↓`);
      console.log(`Vector Search executed?: YES`);
      console.log(`↓`);
      console.log(`Similarity: ${retrieval.topSimilarity.toFixed(2)}`);
      console.log(`↓`);
      console.log(`Threshold: ${threshold.toFixed(2)}`);
      console.log(`↓`);
      console.log(`Fallback: ${retrieval.fallbackTriggered ? 'YES' : 'NO'}`);
      console.log(`↓`);
      console.log(`GPT Called?: ${retrieval.fallbackTriggered ? 'NO' : 'YES'}`);
      console.log(`======================================\n`);

      StructuredLogger.info(`[KnowledgeTools] Tool ${name} executed`, {
        tenantId,
        query,
        retrievedChunks: retrieval.chunks.length,
        latencyMs
      });

      if (retrieval.fallbackTriggered) {
        // Construct fallback refusal instructions
        const dbTopicLinks = await scopedDb.agentTopicLink.findMany({
          where: { tenantId, isActive: true },
          orderBy: { displayOrder: 'asc' },
          take: 5
        });
        let linksText = '';
        if (dbTopicLinks.length > 0) {
          linksText = dbTopicLinks.map((t: any) => t.title).join(', ');
        } else {
          const crawledPages = await scopedDb.crawledPage.findMany({
            where: { tenantId, enabled: true },
            take: 5
          });
          linksText = crawledPages.map((p: any) => p.title || p.url.replace(/^https?:\/\//, '')).join(', ');
        }

        return {
          resultText: `[NOTE FOR THIS TURN]: No knowledge base document matched this specific query. If the user is asking a follow-up or clarification about previously discussed company services, answer naturally using conversation history. If asking an unrelated non-company topic, politely explain that you can only assist with official company services.`,
          sources: []
        };
      }

      return {
        resultText: retrieval.contextText || `No relevant knowledge base or policy entries found matching "${query}".`,
        sources: retrieval.sources
      };
    }

    return { resultText: `Unknown tool: ${name}`, sources: [] };
  }
}
