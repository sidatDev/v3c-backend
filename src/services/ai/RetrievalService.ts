import { generateEmbedding } from '../../utils/openai';
import { prepareSearchQuery } from '../../utils/queryTranslator';
import { StructuredLogger } from '../logger/StructuredLogger';
import { ScopedPrismaClient, BillingDbContext } from '../../lib/prismaScoped';
import { AppError } from '../../middleware/error';

export interface RetrievedChunk {
  id?: string;
  content: string;
  similarity: number;
  sourceTitle?: string;
  sourceUrl?: string;
}

export interface RetrievalResult {
  chunks: RetrievedChunk[];
  contextText: string;
  sources: { title: string; url?: string }[];
  avgSimilarity: number;
  topSimilarity: number;
  fallbackTriggered: boolean;
  /**
   * Timing breakdown for latency instrumentation.
   * All values are milliseconds since the search() call began.
   */
  timings: {
    embeddingMs: number;
    vectorSearchMs: number;
    totalMs: number;
  };
}

export class RetrievalService {
  private static pgvectorVersion: string | null = null;
  private static versionChecked: boolean = false;

  private static async getPgvectorVersion(db: any): Promise<string | null> {
    if (this.versionChecked) return this.pgvectorVersion;
    try {
      if (typeof db.$queryRawUnsafe === 'function') {
        const rows: any[] = await db.$queryRawUnsafe(`SELECT extversion FROM pg_extension WHERE extname = 'vector';`);
        if (rows && rows.length > 0 && rows[0].extversion) {
          this.pgvectorVersion = String(rows[0].extversion);
        }
      }
      this.versionChecked = true;
      console.log(`[RetrievalService] Detected pgvector extension version: ${this.pgvectorVersion || 'unknown'}`);
    } catch (err: any) {
      this.versionChecked = true;
      console.warn('[RetrievalService] Failed to detect pgvector extension version:', err?.message || err);
    }
    return this.pgvectorVersion;
  }

  private static isVersionAtLeast(version: string | null, targetMajor: number, targetMinor: number): boolean {
    if (!version) return false;
    const parts = version.split('.').map(p => parseInt(p, 10));
    const major = parts[0] || 0;
    const minor = parts[1] || 0;
    if (major > targetMajor) return true;
    if (major === targetMajor && minor >= targetMinor) return true;
    return false;
  }

  /**
   * Perform vector search and fallback retrieval for a tenant & user query.
   * Instruments each phase with precise ms timings.
   * Enforces PostgreSQL RLS tenant isolation using ScopedPrismaClient under role v3c_app.
   */
  static async search(
    tenantId: string,
    query: string,
    topK: number = 5,
    minSimilarity: number = 0.3,
    maxContextTokens: number = 1000,
    kbId?: string | null,
    db?: ScopedPrismaClient | BillingDbContext | any
  ): Promise<RetrievalResult> {
    if (!tenantId || typeof tenantId !== 'string' || !tenantId.trim()) {
      throw new AppError('Valid tenantId is required for retrieval', 400);
    }

    if (!db) {
      throw new AppError('Validated database context (ScopedPrismaClient) is required for retrieval', 400);
    }

    const clientTenantId = db.tenantId || db.rlsContext?.tenantId;
    if (!clientTenantId || clientTenantId !== tenantId) {
      throw new AppError('Cross-tenant database access denied', 403);
    }

    const t0 = Date.now();
    const chunks: RetrievedChunk[] = [];
    const sourcesMap: Map<string, { title: string; url?: string }> = new Map();
    let topSimilarity = 0;
    let embeddingMs = 0;
    let vectorSearchMs = 0;
    let originalQuery = query;
    let normalizedQuery = query;
    let translatedQuery = query;

    try {
      // ── Phase 0: Normalize & Translate Query to English for Vector Search ──
      const prepared = await prepareSearchQuery(query);
      originalQuery = prepared.originalQuery;
      normalizedQuery = prepared.normalizedQuery;
      translatedQuery = prepared.translatedQuery;

      console.log('[RetrievalService] Query pipeline:', {
        originalQuery,
        normalizedQuery,
        translatedQuery,
        wasTranslated: prepared.wasTranslated,
      });

      // ── Phase 1: Generate embedding ─────────────────────────────────────────
      const tEmbed0 = Date.now();
      const queryEmbedding = await generateEmbedding(translatedQuery);
      embeddingMs = Date.now() - tEmbed0;

      if (queryEmbedding && queryEmbedding.length > 0) {
        const embeddingSql = `[${queryEmbedding.join(',')}]`;
        const isKbScoped = Boolean(kbId);

        if (isKbScoped) {
          console.log(`[RetrievalService] Scoping vector search to kbId=${kbId} for tenant=${tenantId}`);
        } else {
          console.log(`[RetrievalService] Global vector search for tenant=${tenantId}`);
        }

        // ── Phase 2: pgvector cosine search ──────────────────────────────────
        const tVec0 = Date.now();
        const rawQuery = isKbScoped
          ? `
            SELECT 
              kc.id, 
              kc.content, 
              1 - (kc.embedding::vector <=> $1::vector) as similarity,
              d.source as "sourceUrl",
              kb.name as "sourceTitle"
            FROM "KnowledgeChunk" kc
            JOIN "KnowledgeBase" kb ON kc."kbId" = kb.id
            LEFT JOIN "Document" d ON kc."documentId" = d.id
            WHERE kb."tenantId" = $2 AND kc."kbId" = $3 AND kc.embedding IS NOT NULL
            ORDER BY kc.embedding::vector <=> $1::vector ASC
            LIMIT $4;
          `
          : `
            SELECT id, content, similarity, "sourceUrl", "sourceTitle", metadata
            FROM (
              (
                SELECT
                  kc.id::text as id,
                  kc.content,
                  1 - (kc.embedding::vector <=> $1::vector) as similarity,
                  (kc.embedding::vector <=> $1::vector) as distance,
                  d.source as "sourceUrl",
                  kb.name as "sourceTitle",
                  NULL::jsonb as metadata
                FROM "KnowledgeChunk" kc
                JOIN "KnowledgeBase" kb ON kc."kbId" = kb.id
                LEFT JOIN "Document" d ON kc."documentId" = d.id
                WHERE kb."tenantId" = $2 AND kc.embedding IS NOT NULL
                ORDER BY kc.embedding::vector <=> $1::vector ASC
                LIMIT $3
              )
              UNION ALL
              (
                SELECT
                  dc.id::text as id,
                  dc.content,
                  1 - (dc.embedding::vector <=> $1::vector) as similarity,
                  (dc.embedding::vector <=> $1::vector) as distance,
                  NULL::text as "sourceUrl",
                  kbe."fileName" as "sourceTitle",
                  dc.metadata
                FROM "DocumentChunk" dc
                LEFT JOIN "KnowledgeBaseEntry" kbe ON dc."entryId" = kbe.id
                WHERE dc."tenantId" = $2
                  AND dc.embedding IS NOT NULL
                  AND (kbe.id IS NULL OR kbe.enabled = true)
                ORDER BY dc.embedding::vector <=> $1::vector ASC
                LIMIT $3
              )
            ) combined
            ORDER BY distance ASC
            LIMIT $3;
          `;

        const queryParams = isKbScoped
          ? [embeddingSql, tenantId, kbId, topK]
          : [embeddingSql, tenantId, topK];

        console.log('[RetrievalService] Embedding param preview:', embeddingSql.substring(0, 80));

        const version = await RetrievalService.getPgvectorVersion(db);
        const supportsIterativeScan = RetrievalService.isVersionAtLeast(version, 0, 8);

        const executeVectorQuery = async (tx: any): Promise<any[]> => {
          let iterativeScanApplied = false;
          if (supportsIterativeScan) {
            await tx.$queryRawUnsafe(`SELECT set_config('hnsw.iterative_scan', 'strict_order', true), set_config('hnsw.ef_search', '64', true);`);
            iterativeScanApplied = true;
          } else {
            await tx.$queryRawUnsafe(`SELECT set_config('hnsw.ef_search', '64', true);`);
          }

          console.log(`[RetrievalService] HNSW tuning applied: iterative_scan=${iterativeScanApplied ? 'strict_order' : 'skipped'}, ef_search=64`);

          let results: any[] = await tx.$queryRawUnsafe(rawQuery, ...queryParams);

          // If vectorResults is empty, retry with exact sequential scan
          if (results.length === 0) {
            console.log(`[RetrievalService] Vector results (0). Retrying with enable_indexscan = off...`);
            try {
              await tx.$executeRawUnsafe(`SET LOCAL enable_indexscan = off;`);
              results = await tx.$queryRawUnsafe(rawQuery, ...queryParams);
              console.log(`[RetrievalService] Sequential scan fallback returned: ${results.length} rows`);
            } catch (retryErr: any) {
              console.warn('[RetrievalService] Exact scan retry failed, keeping initial results:', retryErr?.message || retryErr);
            }
          }

          return results;
        };

        let vectorResults: any[] = [];
        try {
          if (typeof db.$scopedTransaction === 'function') {
            vectorResults = await db.$scopedTransaction(async (tx: any) => {
              return executeVectorQuery(tx);
            });
          } else if (typeof db.$queryRawUnsafe === 'function') {
            vectorResults = await executeVectorQuery(db);
          } else {
            throw new AppError('Database client does not support query execution', 500);
          }
        } catch (rawErr: any) {
          console.error('[RetrievalService] Raw pgvector query threw an error:', {
            query: rawQuery,
            params: queryParams,
            error: rawErr?.message || rawErr
          });
          throw rawErr;
        }
        vectorSearchMs = Date.now() - tVec0;

        console.log('[RetrievalService] Raw rows returned:', vectorResults.length);
        if (vectorResults.length === 0) {
          console.warn('[RetrievalService] Vector query returned 0 rows for query:', {
            query,
            kbId: kbId || null,
            tenantId
          });
        }

        if (vectorResults && vectorResults.length > 0) {
          topSimilarity = parseFloat(vectorResults[0].similarity) || 0;
          for (const res of vectorResults) {
            const sim = parseFloat(res.similarity) || 0;
            // Strip noisy markdown image links (e.g. crawled footer/social icons) before length check
            const cleanedContent = (res.content || '')
              .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
              .replace(/\n{3,}/g, '\n\n')
              .trim();
            // Content length filter: skip noise chunks with < 20 meaningful characters
            if (cleanedContent.length < 20) {
              console.log(`[RetrievalService] Skipped noise chunk (content length < 20): ${cleanedContent.length} chars`);
              continue;
            }
            let title = res.sourceTitle || 'Knowledge Base Chunk';
            let url: string | undefined = res.sourceUrl;

            if (res.metadata) {
              const meta = res.metadata as any;
              title = meta.filename || meta.title || title;
              url = meta.url || url;
            }

            chunks.push({
              id: res.id,
              content: cleanedContent,
              similarity: sim,
              sourceTitle: title,
              sourceUrl: url
            });

            sourcesMap.set(title + (url || ''), { title, url });
          }
        }
      }
    } catch (err: any) {
      if (err instanceof AppError) {
        throw err;
      }
      StructuredLogger.warn('[RetrievalService] Vector search failed', {
        tenantId,
        kbId: kbId || null,
        error: err?.message || err
      });
    }

    const fallbackTriggered = chunks.length === 0;

    const contextText = chunks.map(c => `[SOURCE: ${c.sourceTitle || 'Knowledge Base'}]\n${c.content}`).join('\n\n---\n\n');
    const sources = Array.from(sourcesMap.values());
    const totalSim = chunks.reduce((acc, c) => acc + c.similarity, 0);
    const avgSimilarity = chunks.length > 0 ? totalSim / chunks.length : 0;
    const similarityScores = chunks.map(c => ({
      id: c.id,
      title: c.sourceTitle,
      similarity: Number(c.similarity.toFixed(4))
    }));

    const maxChars = maxContextTokens * 4;
    const truncatedContext = contextText.length > maxChars ? contextText.substring(0, maxChars) + '\n[... truncated ...]' : contextText;

    const totalMs = Date.now() - t0;
    const timings = { embeddingMs, vectorSearchMs, totalMs };

    console.log('[RetrievalService] Similarity scores:', {
      originalQuery,
      normalizedQuery,
      translatedQuery,
      topSimilarity: Number(topSimilarity.toFixed(4)),
      avgSimilarity: Number(avgSimilarity.toFixed(4)),
      scores: similarityScores,
    });

    StructuredLogger.info('[RetrievalService] Search completed', {
      tenantId,
      kbId: kbId || null,
      originalQuery,
      normalizedQuery,
      translatedQuery,
      retrievedChunks: chunks.length,
      topSimilarity,
      avgSimilarity,
      similarityScores,
      fallbackTriggered,
      timings
    });

    // Latency budget warning
    if (totalMs > 400) {
      console.warn(`[RetrievalService] ⚠ LATENCY BUDGET EXCEEDED: total=${totalMs}ms (embedding=${embeddingMs}ms, pgvector=${vectorSearchMs}ms). Target: <400ms`);
    }

    return {
      chunks,
      contextText: truncatedContext,
      sources,
      avgSimilarity,
      topSimilarity,
      fallbackTriggered,
      timings
    };
  }
}
