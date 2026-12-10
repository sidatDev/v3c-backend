import { FastifyInstance, FastifyPluginOptions, FastifyRequest, FastifyReply } from 'fastify';
import { randomUUID } from 'crypto';
import path from 'path';
import fs from 'fs';
import { protect } from '../middleware/auth';
import { DocumentProcessorService } from '../services/kb/DocumentProcessorService';

function getAuthorizedTenantId(request: FastifyRequest): string {
  const user = (request as any).user;
  if (!user || !user.tenantId) {
    throw new Error('Tenant context missing from authenticated session');
  }
  return user.tenantId;
}

function getScopedDb(request: FastifyRequest): any {
  const db = (request as any).prisma;
  if (!db) {
    throw new Error('Validated database context (request.prisma) is required');
  }
  return db;
}

export default async function dashboardKbRoutes(fastify: FastifyInstance, options?: FastifyPluginOptions) {

  // @route   GET /api/dashboard/knowledge-bases
  // @desc    List all knowledge bases for the tenant
  fastify.get('/knowledge-bases', { preHandler: protect }, async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = getAuthorizedTenantId(request);
    const db = getScopedDb(request);
    const kbs = await db.knowledgeBase.findMany({
      where: { tenantId },
      include: {
        _count: {
          select: { documents: true, agents: true }
        }
      },
      orderBy: { createdAt: 'desc' }
    });
    return {
      status: 'success',
      data: kbs
    };
  });

  // @route   POST /api/dashboard/knowledge-bases
  // @desc    Create a new knowledge base for the tenant
  fastify.post('/knowledge-bases', { preHandler: protect }, async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = getAuthorizedTenantId(request);
    const db = getScopedDb(request);
    const body = (request.body as any) || {};
    const { name, description } = body;

    if (!name || typeof name !== 'string' || name.trim() === '') {
      return reply.status(400).send({
        status: 'error',
        message: 'Name is required'
      });
    }

    const newKb = await db.knowledgeBase.create({
      data: {
        id: randomUUID(),
        name: name.trim(),
        description: description ? String(description).trim() : null,
        tenantId,
        updatedAt: new Date()
      }
    });

    return reply.status(201).send({
      status: 'success',
      data: newKb
    });
  });

  // @route   PATCH /api/dashboard/knowledge-bases/:id
  // @desc    Update a knowledge base
  fastify.patch('/knowledge-bases/:id', { preHandler: protect }, async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = getAuthorizedTenantId(request);
    const db = getScopedDb(request);
    const { id } = request.params as { id: string };
    const body = (request.body as any) || {};

    const existingKb = await db.knowledgeBase.findUnique({
      where: { id }
    });

    if (!existingKb) {
      return reply.status(404).send({
        status: 'error',
        message: 'Knowledge base not found'
      });
    }

    if (existingKb.tenantId !== tenantId) {
      return reply.status(403).send({
        status: 'error',
        message: 'Forbidden: Cannot modify a Knowledge base belonging to another tenant'
      });
    }

    const updateData: any = { updatedAt: new Date() };
    if (body.name !== undefined) updateData.name = String(body.name).trim();
    if (body.description !== undefined) updateData.description = body.description ? String(body.description).trim() : null;

    const updatedKb = await db.knowledgeBase.update({
      where: { id },
      data: updateData
    });

    return reply.status(200).send({
      status: 'success',
      data: updatedKb
    });
  });

  // @route   DELETE /api/dashboard/knowledge-bases/:id
  // @desc    Delete a knowledge base and clean up associated files
  fastify.delete('/knowledge-bases/:id', { preHandler: protect }, async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = getAuthorizedTenantId(request);
    const db = getScopedDb(request);
    const { id } = request.params as { id: string };

    const existingKb = await db.knowledgeBase.findUnique({
      where: { id }
    });

    if (!existingKb) {
      return reply.status(404).send({
        status: 'error',
        message: 'Knowledge base not found'
      });
    }

    if (existingKb.tenantId !== tenantId) {
      return reply.status(403).send({
        status: 'error',
        message: 'Forbidden: Cannot delete a Knowledge base belonging to another tenant'
      });
    }

    // Precise disk file cleanup for uploaded documents in this KB
    const uploadsDir = path.resolve(__dirname, '../../uploads');
    try {
      const docs = await db.document.findMany({
        where: { kbId: id },
        select: { source: true, type: true }
      });
      for (const d of docs) {
        if ((d.type === 'txt' || d.type === 'pdf') && d.source) {
          const resolved = path.resolve(d.source);
          if (resolved.startsWith(uploadsDir)) {
            await fs.promises.unlink(resolved).catch(() => {});
          }
        }
      }
    } catch (_) {}

    await db.knowledgeBase.delete({
      where: { id }
    });

    return reply.status(200).send({
      status: 'success',
      message: 'Knowledge base deleted'
    });
  });

  // @route   POST /api/dashboard/knowledge-bases/:kbId/documents
  // @desc    Add a content source document to a knowledge base
  fastify.post('/knowledge-bases/:kbId/documents', { preHandler: protect }, async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = getAuthorizedTenantId(request);
    const db = getScopedDb(request);
    const { kbId } = request.params as { kbId: string };
    const body = (request.body as any) || {};
    const { type = 'url', source } = body;

    const existingKb = await db.knowledgeBase.findUnique({
      where: { id: kbId }
    });

    if (!existingKb) {
      return reply.status(404).send({
        status: 'error',
        message: 'Knowledge base not found'
      });
    }

    if (existingKb.tenantId !== tenantId) {
      return reply.status(403).send({
        status: 'error',
        message: 'Forbidden: Cannot add documents to a Knowledge base belonging to another tenant'
      });
    }

    if (!source || typeof source !== 'string' || source.trim() === '') {
      return reply.status(400).send({
        status: 'error',
        message: 'Source content/URL is required'
      });
    }

    const VALID_DOC_TYPES = ['url', 'text', 'txt', 'pdf'] as const;
    if (!VALID_DOC_TYPES.includes(type)) {
      return reply.status(400).send({
        status: 'error',
        message: `Invalid document type. Must be one of: ${VALID_DOC_TYPES.join(', ')}`
      });
    }

    const document = await db.document.create({
      data: {
        id: randomUUID(),
        kbId,
        type,
        source: source.trim(),
        status: 'pending',
        createdAt: new Date()
      }
    });

    return reply.status(201).send({
      status: 'success',
      data: document
    });
  });

  // @route   POST /api/dashboard/knowledge-bases/:kbId/documents/upload
  // @desc    Upload a Base64-encoded file (txt or pdf) with collision-resistant UUID and path traversal guards
  fastify.post('/knowledge-bases/:kbId/documents/upload', { preHandler: protect }, async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = getAuthorizedTenantId(request);
    const db = getScopedDb(request);
    const { kbId } = request.params as { kbId: string };
    const body = (request.body as any) || {};
    const { filename, type, content } = body;

    const existingKb = await db.knowledgeBase.findUnique({
      where: { id: kbId }
    });

    if (!existingKb) {
      return reply.status(404).send({
        status: 'error',
        message: 'Knowledge base not found'
      });
    }

    if (existingKb.tenantId !== tenantId) {
      return reply.status(403).send({
        status: 'error',
        message: 'Forbidden: Cannot upload documents to a Knowledge base belonging to another tenant'
      });
    }

    if (!filename || typeof filename !== 'string' || filename.trim() === '') {
      return reply.status(400).send({
        status: 'error',
        message: 'filename is required'
      });
    }

    // Path traversal security check
    const safeFilename = path.basename(filename.trim());
    if (!safeFilename || safeFilename === '.' || safeFilename === '..' || filename.includes('..')) {
      return reply.status(400).send({
        status: 'error',
        message: 'Invalid filename'
      });
    }

    const VALID_UPLOAD_TYPES = ['txt', 'pdf'] as const;
    if (!type || !VALID_UPLOAD_TYPES.includes(type)) {
      return reply.status(400).send({
        status: 'error',
        message: `Invalid file type. Must be one of: ${VALID_UPLOAD_TYPES.join(', ')}`
      });
    }

    if (!content || typeof content !== 'string' || content.trim() === '') {
      return reply.status(400).send({
        status: 'error',
        message: 'content (base64 encoded file content) is required'
      });
    }

    // File size guard (25MB limit)
    if (content.length > 35 * 1024 * 1024) {
      return reply.status(400).send({
        status: 'error',
        message: 'File exceeds maximum upload size limit of 25MB'
      });
    }

    const uploadsDir = path.resolve(__dirname, '../../uploads');
    await fs.promises.mkdir(uploadsDir, { recursive: true });

    // Generate collision-resistant stored filename with randomUUID()
    const storedFileName = `${tenantId}_${kbId}_${randomUUID()}_${safeFilename}`;
    const absoluteFilePath = path.join(uploadsDir, storedFileName);

    // Boundary check: ensure path does not escape uploads directory
    if (!absoluteFilePath.startsWith(uploadsDir)) {
      return reply.status(400).send({
        status: 'error',
        message: 'Storage boundary violation'
      });
    }

    const base64Data = content.includes(';base64,') ? content.split(';base64,').pop()! : content.trim();
    const fileBuffer = Buffer.from(base64Data, 'base64');

    if (fileBuffer.length > 25 * 1024 * 1024) {
      return reply.status(400).send({
        status: 'error',
        message: 'File buffer exceeds maximum upload size limit of 25MB'
      });
    }

    await fs.promises.writeFile(absoluteFilePath, fileBuffer);

    const document = await db.document.create({
      data: {
        id: randomUUID(),
        kbId,
        type,
        source: absoluteFilePath,
        status: 'pending',
        createdAt: new Date()
      }
    });

    return reply.status(200).send({
      status: 'success',
      documentId: document.id,
      message: 'File uploaded successfully'
    });
  });

  // @route   GET /api/dashboard/knowledge-bases/:kbId/documents
  // @desc    List all documents for a knowledge base
  fastify.get('/knowledge-bases/:kbId/documents', { preHandler: protect }, async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = getAuthorizedTenantId(request);
    const db = getScopedDb(request);
    const { kbId } = request.params as { kbId: string };

    const existingKb = await db.knowledgeBase.findUnique({
      where: { id: kbId }
    });

    if (!existingKb) {
      return reply.status(404).send({
        status: 'error',
        message: 'Knowledge base not found'
      });
    }

    if (existingKb.tenantId !== tenantId) {
      return reply.status(403).send({
        status: 'error',
        message: 'Forbidden: Cannot view documents for a Knowledge base belonging to another tenant'
      });
    }

    const documents = await db.document.findMany({
      where: { kbId },
      orderBy: { createdAt: 'desc' }
    });

    return reply.status(200).send({
      status: 'success',
      data: documents
    });
  });

  // @route   DELETE /api/dashboard/knowledge-bases/:kbId/documents/:documentId
  // @desc    Delete a specific document and its storage file
  fastify.delete('/knowledge-bases/:kbId/documents/:documentId', { preHandler: protect }, async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = getAuthorizedTenantId(request);
    const db = getScopedDb(request);
    const { kbId, documentId } = request.params as { kbId: string; documentId: string };

    const existingDoc = await db.document.findFirst({
      where: { id: documentId, kbId, kb: { tenantId } },
      select: { id: true, source: true, type: true }
    });

    if (!existingDoc) {
      return reply.status(404).send({
        status: 'error',
        message: 'Document not found'
      });
    }

    // Precise disk cleanup if local file
    if ((existingDoc.type === 'txt' || existingDoc.type === 'pdf') && existingDoc.source) {
      const uploadsDir = path.resolve(__dirname, '../../uploads');
      const resolved = path.resolve(existingDoc.source);
      if (resolved.startsWith(uploadsDir)) {
        await fs.promises.unlink(resolved).catch(() => {});
      }
    }

    await db.document.delete({
      where: { id: documentId }
    });

    return reply.status(200).send({
      status: 'success',
      message: 'Document deleted'
    });
  });

  // @route   POST /api/dashboard/knowledge-bases/:kbId/documents/:documentId/process
  // @desc    Trigger processing of a document under ScopedPrismaClient
  fastify.post('/knowledge-bases/:kbId/documents/:documentId/process', { preHandler: protect }, async (request: FastifyRequest, reply: FastifyReply) => {
    const tenantId = getAuthorizedTenantId(request);
    const db = getScopedDb(request);
    const { kbId, documentId } = request.params as { kbId: string; documentId: string };

    const existingKb = await db.knowledgeBase.findUnique({
      where: { id: kbId }
    });

    if (!existingKb) {
      return reply.status(404).send({
        status: 'error',
        message: 'Knowledge base not found'
      });
    }

    if (existingKb.tenantId !== tenantId) {
      return reply.status(403).send({
        status: 'error',
        message: 'Forbidden: Cannot process documents for a Knowledge base belonging to another tenant'
      });
    }

    try {
      await DocumentProcessorService.processDocument(documentId, tenantId, db);
      const updatedDoc = await db.document.findUnique({
        where: { id: documentId }
      });

      if (updatedDoc?.status === 'failed' && updatedDoc?.type === 'pdf') {
        return reply.status(200).send({
          status: 'failed',
          documentStatus: 'failed',
          message: 'No text extracted from PDF',
          note: 'No text extracted from PDF'
        });
      }

      return reply.status(200).send({
        status: 'success',
        documentStatus: updatedDoc?.status || 'ready',
        message: 'Document processing initiated'
      });
    } catch (err: any) {
      const statusCode = err.statusCode || (err.message?.includes('Forbidden') ? 403 : 500);
      return reply.status(statusCode).send({
        status: 'error',
        message: err.message || 'Internal server error while processing document'
      });
    }
  });
}
