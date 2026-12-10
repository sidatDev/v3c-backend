import { randomUUID } from 'crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import pdfParse from 'pdf-parse';
import { generateEmbedding, chunkText } from '../../utils/openai';
import { ScopedPrismaClient, BillingDbContext } from '../../lib/prismaScoped';

export class DocumentProcessorError extends Error {
  statusCode: number;
  code?: string;
  constructor(message: string, statusCode: number = 500, code?: string) {
    super(message);
    this.name = 'DocumentProcessorError';
    this.statusCode = statusCode;
    if (code) this.code = code;
  }
}

/**
 * Strips script tags, style tags, HTML tags, and condenses whitespace.
 */
function cleanHtml(html: string): string {
  return html
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, ' ')
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export class DocumentProcessorService {
  /**
   * Process a pending document:
   * 1. Verify tenant isolation under validated ScopedPrismaClient.
   * 2. Fetch & extract text (strip HTML for URLs, parse PDF/TXT).
   * 3. Split text into ~500-800 character chunks.
   * 4. Generate 1536-dim vector embeddings for each chunk.
   * 5. Atomically insert KnowledgeChunk records & update Document status to 'ready' under transaction.
   */
  static async processDocument(
    documentId: string,
    tenantId: string,
    db?: ScopedPrismaClient | BillingDbContext | any
  ): Promise<void> {
    if (!documentId || typeof documentId !== 'string' || !documentId.trim()) {
      throw new DocumentProcessorError('Valid documentId is required', 400, 'MISSING_DOCUMENT_ID');
    }
    if (!tenantId || typeof tenantId !== 'string' || !tenantId.trim()) {
      throw new DocumentProcessorError('Valid tenantId is required', 400, 'MISSING_TENANT_ID');
    }
    if (!db) {
      throw new DocumentProcessorError('Validated database context (ScopedPrismaClient) is required', 400, 'DATABASE_CLIENT_REQUIRED');
    }

    const clientTenantId = (db as any).tenantId || (db as any).rlsContext?.tenantId;
    if (!clientTenantId || clientTenantId !== tenantId) {
      throw new DocumentProcessorError('Cross-tenant database access denied', 403, 'TENANT_CONTEXT_MISMATCH');
    }

    console.log(`[DocumentProcessorService] Starting processing for doc=${documentId}, tenant=${tenantId}`);

    // Step A: Fetch & Verify under RLS-scoped client
    const document = await db.document.findUnique({
      where: { id: documentId },
      include: { kb: true },
    });

    if (!document) {
      throw new DocumentProcessorError('Document not found', 404);
    }

    if (!document.kb || document.kb.tenantId !== tenantId) {
      console.warn(`[DocumentProcessorService] Tenant mismatch: doc tenant=${document.kb?.tenantId}, req tenant=${tenantId}`);
      throw new DocumentProcessorError('Forbidden: Document does not belong to tenant', 403);
    }

    // Gracefully handle if already processed or actively processing
    if (document.status === 'ready') {
      console.log(`[DocumentProcessorService] Document ${documentId} is already ready. Skipping.`);
      return;
    }

    if (document.status === 'processing') {
      console.log(`[DocumentProcessorService] Document ${documentId} is already processing. Skipping.`);
      return;
    }

    // Mark as processing
    await db.document.update({
      where: { id: documentId },
      data: { status: 'processing' },
    });

    try {
      // Step B: Fetch Content
      let rawText = '';

      if (document.type === 'url') {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15000);

        try {
          const res = await fetch(document.source, {
            signal: controller.signal,
            headers: {
              'User-Agent': 'V3C-DocumentProcessor/1.0',
              'Accept': 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8',
            },
          });

          if (!res.ok) {
            throw new Error(`Failed to fetch URL (${res.status} ${res.statusText})`);
          }

          const html = await res.text();
          rawText = cleanHtml(html);
        } finally {
          clearTimeout(timeout);
        }
      } else if (document.type === 'text') {
        rawText = document.source.trim();
      } else if (document.type === 'txt') {
        if (document.source.includes('..') || path.isAbsolute(document.source) === false && document.source.startsWith('.')) {
          throw new DocumentProcessorError('Path traversal detected in document source', 400, 'PATH_TRAVERSAL_DETECTED');
        }
        const resolvedPath = path.resolve(document.source);
        const stat = await fs.stat(resolvedPath);
        if (stat.size > 25 * 1024 * 1024) {
          throw new DocumentProcessorError('File exceeds maximum allowable size of 25MB', 400, 'FILE_TOO_LARGE');
        }
        const fileContent = await fs.readFile(resolvedPath, 'utf-8');
        rawText = fileContent.trim();
      } else if (document.type === 'pdf') {
        if (document.source.includes('..') || path.isAbsolute(document.source) === false && document.source.startsWith('.')) {
          throw new DocumentProcessorError('Path traversal detected in document source', 400, 'PATH_TRAVERSAL_DETECTED');
        }
        const resolvedPath = path.resolve(document.source);
        const stat = await fs.stat(resolvedPath);
        if (stat.size > 25 * 1024 * 1024) {
          throw new DocumentProcessorError('File exceeds maximum allowable size of 25MB', 400, 'FILE_TOO_LARGE');
        }
        try {
          const buffer = await fs.readFile(resolvedPath);
          const data = await pdfParse(buffer);
          const text = (data?.text || '').replace(/\s+/g, ' ').trim();

          if (!text) {
            console.warn(
              `[DocumentProcessorService] No text extracted from PDF for doc ${documentId}. Marking document as failed.`
            );
            await db.document.update({
              where: { id: documentId },
              data: { status: 'failed' },
            });
            return;
          }

          rawText = text;
        } catch (pdfErr: any) {
          console.warn(
            `[DocumentProcessorService] Failed to parse PDF for doc ${documentId} (${pdfErr?.message || pdfErr}). Note: No text extracted from PDF. Marking document as failed.`
          );
          await db.document.update({
            where: { id: documentId },
            data: { status: 'failed' },
          });
          return;
        }
      } else {
        throw new Error(`Unsupported document type: ${document.type}`);
      }

      if (!rawText || rawText.trim().length === 0) {
        throw new Error('No readable text content extracted from document source');
      }

      console.log(`[DocumentProcessorService] Extracted ${rawText.length} characters from doc ${documentId}`);

      // Step C: Chunking (max ~800 chars respecting sentence boundaries)
      const textChunks = chunkText(rawText, 800);
      if (!textChunks || textChunks.length === 0) {
        throw new Error('Failed to generate chunks from document content');
      }

      console.log(`[DocumentProcessorService] Generated ${textChunks.length} chunks for doc ${documentId}`);

      // Step D: Embeddings
      const chunksWithEmbeddings: { id: string; content: string; embedding: number[] }[] = [];

      for (let i = 0; i < textChunks.length; i++) {
        const chunk = textChunks[i];
        const embedding = await generateEmbedding(chunk);

        if (!embedding || embedding.length === 0) {
          console.warn(`[DocumentProcessorService] Empty embedding generated for chunk ${i} of doc ${documentId}. Retrying once...`);
          const retryEmbedding = await generateEmbedding(chunk);
          if (!retryEmbedding || retryEmbedding.length === 0) {
            throw new Error(`Embedding generation failed for chunk index ${i}`);
          }
          chunksWithEmbeddings.push({
            id: randomUUID(),
            content: chunk,
            embedding: retryEmbedding,
          });
        } else {
          chunksWithEmbeddings.push({
            id: randomUUID(),
            content: chunk,
            embedding,
          });
        }
      }

      console.log(`[DocumentProcessorService] Successfully embedded ${chunksWithEmbeddings.length} chunks`);

      // Step E & F: Transactional save into KnowledgeChunk & update status to 'ready' under RLS context
      const executeSave = async (tx: any) => {
        // Clear previous chunks for idempotency if re-processed
        await tx.knowledgeChunk.deleteMany({
          where: { documentId: document.id },
        });
        // Bulk insert new chunks
        await tx.knowledgeChunk.createMany({
          data: chunksWithEmbeddings.map((c) => ({
            id: c.id,
            kbId: document.kbId,
            documentId: document.id,
            content: c.content,
            embedding: c.embedding,
          })),
        });
        // Update document status to ready
        await tx.document.update({
          where: { id: document.id },
          data: { status: 'ready' },
        });
      };

      if (typeof db.$scopedTransaction === 'function') {
        await db.$scopedTransaction(executeSave);
      } else if (typeof db.$transaction === 'function') {
        await db.$transaction(executeSave);
      } else {
        await executeSave(db);
      }

      console.log(`[DocumentProcessorService] Document ${documentId} successfully processed and marked ready.`);
    } catch (error: any) {
      console.error(`[DocumentProcessorService] Processing failed for doc ${documentId}:`, error?.message || error);

      // Finalize error state: set status to 'failed'
      try {
        await db.document.update({
          where: { id: documentId },
          data: { status: 'failed' },
        });
      } catch (dbErr) {
        console.error('[DocumentProcessorService] Failed to mark document status as failed in DB:', dbErr);
      }

      throw error;
    }
  }
}

// Named export as requested
export const processDocument = DocumentProcessorService.processDocument;
