import { FastifyInstance, FastifyPluginOptions } from 'fastify';
import { randomUUID } from 'crypto';
import prisma from '../lib/prisma';
import { protect } from '../middleware/auth';
import { AppError } from '../middleware/error';
import { TenantConfigCache } from '../services/cache/TenantConfigCache';
import { applyTenantScope, effectiveTenantId } from '../utils/tenantScope';
import { validateKnowledgeBaseOwnership, resolveAgentKnowledgeBaseIdOnCreate } from '../utils/kbValidation';
import { VoicePersonaLibraryService } from '../services/voice/VoicePersonaLibraryService';

export default async function agentsRoutes(fastify: FastifyInstance, options: FastifyPluginOptions) {

  // @route   GET /api/agents
  // @desc    List all agents for tenant
  fastify.get('/', { preHandler: protect }, async (request, reply) => {
    const user = request.user!;
    const scopedWhere = applyTenantScope({}, user);

    const agents = await prisma.agent.findMany({
      where: scopedWhere,
      include: {
        RetrievalConfig: true,
        AgentTopicLink: {
          orderBy: { displayOrder: 'asc' }
        },
        Domain: {
          select: { id: true, domain: true, publicKey: true }
        },
        KnowledgeBase: {
          select: { id: true, name: true }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    return {
      status: 'success',
      data: agents
    };
  });

  // @route   GET /api/agents/:id
  // @desc    Get agent detail
  fastify.get('/:id', { preHandler: protect }, async (request, reply) => {
    const user = request.user!;
    const { id } = request.params as { id: string };

    const scopedWhere = applyTenantScope({ id }, user);

    const agent = await prisma.agent.findFirst({
      where: scopedWhere,
      include: {
        RetrievalConfig: true,
        AgentTopicLink: {
          orderBy: { displayOrder: 'asc' }
        },
        Domain: true,
        KnowledgeBase: {
          select: { id: true, name: true }
        }
      }
    });

    if (!agent) {
      throw new AppError('Agent not found', 404);
    }

    return {
      status: 'success',
      data: agent
    };
  });

  // @route   POST /api/agents
  // @desc    Create a new AI Agent
  fastify.post('/', { preHandler: protect }, async (request, reply) => {
    const tenantId = effectiveTenantId(request.user);
    if (!tenantId) {
      throw new AppError('Tenant required', 400);
    }

    const body = request.body as any;
    const agentId = randomUUID();

    if (body.isDefault) {
      await prisma.agent.updateMany({
        where: { tenantId },
        data: { isDefault: false }
      });
    }

    const validatedKbId = await resolveAgentKnowledgeBaseIdOnCreate(body.knowledgeBaseId, tenantId);

    const agent = await prisma.agent.create({
      data: {
        id: agentId,
        tenantId,
        name: body.name || 'New AI Agent',
        description: body.description || null,
        type: body.type || 'general',
        isDefault: Boolean(body.isDefault),
        knowledgeBaseId: validatedKbId,
        voice: body.voice || 'alloy',
        language: body.language || 'English',
        systemPrompt: body.systemPrompt || 'You are an AI Virtual Customer Assistant.',
        initialGreetingMessage: body.initialGreetingMessage || 'Hi! How can I help you today?',
        defaultMode: body.defaultMode || 'VOICE',
        widgetMode: body.widgetMode || 'BOTH',
        accentColor: body.accentColor || '#4F46E5',
        speechSpeed: body.speechSpeed ?? 1.0,
        voiceStability: body.voiceStability ?? 0.5,
        voiceWarmth: body.voiceWarmth ?? 0.5,
        autoLanguageDetection: body.autoLanguageDetection ?? true,
        supportedLanguages: body.supportedLanguages || ['English'],
        isActive: body.isActive ?? true,
        updatedAt: new Date()
      }
    });

    // Auto-create default RetrievalConfig for agent
    await prisma.retrievalConfig.create({
      data: {
        agentId,
        tenantId,
        similarityThreshold: 0.3,
        topK: 5,
        maxContextTokens: 1000,
        fallbackMode: 'topic_suggestion',
        fallbackMessage: 'I can only answer questions about our services. Here are some topics I can help with:',
        fallbackMessageUrdu: 'میں صرف ہماری خدمات کے بارے میں سوالات کا جواب دے سکتا ہوں۔',
        maxTopicLinks: 5
      }
    });

    TenantConfigCache.invalidate(tenantId);

    return {
      status: 'success',
      data: agent
    };
  });

  // @route   PUT /api/agents/:id
  // @desc    Update agent profile & settings
  fastify.put('/:id', { preHandler: protect }, async (request, reply) => {
    const user = request.user!;
    const { id } = request.params as { id: string };
    const body = request.body as any;

    const scopedWhere = applyTenantScope({ id }, user);

    const existing = await prisma.agent.findFirst({
      where: scopedWhere
    });

    if (!existing) {
      throw new AppError('Agent not found', 404);
    }

    const updatedVoiceSettings = body.voiceSettings !== undefined 
      ? body.voiceSettings 
      : (body.gender !== undefined 
          ? { ...((existing.voiceSettings as object) || {}), gender: body.gender } 
          : existing.voiceSettings);

    if (body.isDefault === true && existing.tenantId) {
      await prisma.agent.updateMany({
        where: { tenantId: existing.tenantId },
        data: { isDefault: false }
      });
    }

    const nextKbId =
      body.knowledgeBaseId !== undefined
        ? await validateKnowledgeBaseOwnership(
            body.knowledgeBaseId,
            effectiveTenantId(user) || existing.tenantId
          )
        : existing.knowledgeBaseId;

    const updated = await prisma.agent.update({
      where: { id },
      data: {
        name: body.name !== undefined ? body.name : existing.name,
        description: body.description !== undefined ? body.description : existing.description,
        type: body.type !== undefined ? body.type : existing.type,
        isDefault: body.isDefault !== undefined ? Boolean(body.isDefault) : existing.isDefault,
        knowledgeBaseId: nextKbId,
        voice: body.voice !== undefined ? body.voice : existing.voice,
        language: body.language !== undefined ? body.language : existing.language,
        systemPrompt: body.systemPrompt !== undefined ? body.systemPrompt : existing.systemPrompt,
        initialGreetingMessage: body.initialGreetingMessage !== undefined ? body.initialGreetingMessage : existing.initialGreetingMessage,
        defaultMode: body.defaultMode !== undefined ? body.defaultMode : existing.defaultMode,
        widgetMode: body.widgetMode !== undefined ? body.widgetMode : existing.widgetMode,
        accentColor: body.accentColor !== undefined ? body.accentColor : existing.accentColor,
        speechSpeed: body.speechSpeed !== undefined ? Number(body.speechSpeed) : existing.speechSpeed,
        voiceStability: body.voiceStability !== undefined ? Number(body.voiceStability) : existing.voiceStability,
        voiceWarmth: body.voiceWarmth !== undefined ? Number(body.voiceWarmth) : existing.voiceWarmth,
        autoLanguageDetection: body.autoLanguageDetection !== undefined ? Boolean(body.autoLanguageDetection) : existing.autoLanguageDetection,
        supportedLanguages: body.supportedLanguages !== undefined ? body.supportedLanguages : existing.supportedLanguages,
        voiceSettings: updatedVoiceSettings,
        isActive: body.isActive !== undefined ? Boolean(body.isActive) : existing.isActive,
        updatedAt: new Date()
      }
    });

    if (existing.tenantId) TenantConfigCache.invalidate(existing.tenantId);

    return {
      status: 'success',
      data: updated
    };
  });

  // @route   DELETE /api/agents/:id
  // @desc    Delete agent
  fastify.delete('/:id', { preHandler: protect }, async (request, reply) => {
    const user = request.user!;
    const { id } = request.params as { id: string };

    const scopedWhere = applyTenantScope({ id }, user);

    const existing = await prisma.agent.findFirst({
      where: scopedWhere
    });

    if (!existing) {
      throw new AppError('Agent not found', 404);
    }

    await prisma.agent.delete({ where: { id } });
    if (existing.tenantId) TenantConfigCache.invalidate(existing.tenantId);

    return {
      status: 'success',
      message: 'Agent deleted successfully'
    };
  });

  // @route   GET /api/agents/:id/retrieval-config
  // @desc    Get retrieval configuration for agent
  fastify.get('/:id/retrieval-config', { preHandler: protect }, async (request, reply) => {
    const user = request.user!;
    const { id: agentId } = request.params as { id: string };

    const agent = await prisma.agent.findFirst({
      where: applyTenantScope({ id: agentId }, user)
    });

    if (!agent) {
      throw new AppError('Agent not found', 404);
    }

    let config = await prisma.retrievalConfig.findUnique({
      where: { agentId }
    });

    if (!config && agent.tenantId) {
      config = await prisma.retrievalConfig.create({
        data: {
          agentId,
          tenantId: agent.tenantId,
          similarityThreshold: 0.3,
          topK: 5,
          maxContextTokens: 1000,
          fallbackMode: 'topic_suggestion',
          fallbackMessage: 'I can only answer questions about our services. Here are some topics I can help with:',
          fallbackMessageUrdu: 'میں صرف ہماری خدمات کے بارے میں سوالات کا جواب دے سکتا ہوں۔',
          maxTopicLinks: 5
        }
      });
    }

    return {
      status: 'success',
      data: config
    };
  });

  // @route   PUT /api/agents/:id/retrieval-config
  // @desc    Update retrieval configuration for agent
  fastify.put('/:id/retrieval-config', { preHandler: protect }, async (request, reply) => {
    const user = request.user!;
    const { id: agentId } = request.params as { id: string };
    const body = request.body as any;

    const agent = await prisma.agent.findFirst({
      where: applyTenantScope({ id: agentId }, user)
    });

    if (!agent) {
      throw new AppError('Agent not found', 404);
    }

    const config = await prisma.retrievalConfig.upsert({
      where: { agentId },
      create: {
        agentId,
        tenantId: agent.tenantId,
        similarityThreshold: body.similarityThreshold !== undefined ? Number(body.similarityThreshold) : 0.3,
        topK: body.topK !== undefined ? Number(body.topK) : 5,
        maxContextTokens: body.maxContextTokens !== undefined ? Number(body.maxContextTokens) : 1000,
        chunkSize: body.chunkSize !== undefined ? Number(body.chunkSize) : 800,
        chunkOverlap: body.chunkOverlap !== undefined ? Number(body.chunkOverlap) : 100,
        fallbackMode: body.fallbackMode || 'topic_suggestion',
        fallbackMessage: body.fallbackMessage ?? null,
        fallbackMessageUrdu: body.fallbackMessageUrdu ?? null,
        maxTopicLinks: body.maxTopicLinks !== undefined ? Number(body.maxTopicLinks) : 5
      },
      update: {
        similarityThreshold: body.similarityThreshold !== undefined ? Number(body.similarityThreshold) : undefined,
        topK: body.topK !== undefined ? Number(body.topK) : undefined,
        maxContextTokens: body.maxContextTokens !== undefined ? Number(body.maxContextTokens) : undefined,
        chunkSize: body.chunkSize !== undefined ? Number(body.chunkSize) : undefined,
        chunkOverlap: body.chunkOverlap !== undefined ? Number(body.chunkOverlap) : undefined,
        fallbackMode: body.fallbackMode || undefined,
        fallbackMessage: body.fallbackMessage !== undefined ? body.fallbackMessage : undefined,
        fallbackMessageUrdu: body.fallbackMessageUrdu !== undefined ? body.fallbackMessageUrdu : undefined,
        maxTopicLinks: body.maxTopicLinks !== undefined ? Number(body.maxTopicLinks) : undefined,
        updatedAt: new Date()
      }
    });

    if (agent.tenantId) TenantConfigCache.invalidate(agent.tenantId);

    return {
      status: 'success',
      data: config
    };
  });

  // @route   GET /api/agents/:id/topic-links
  // @desc    Get topic links for agent
  fastify.get('/:id/topic-links', { preHandler: protect }, async (request, reply) => {
    const user = request.user!;
    const { id: agentId } = request.params as { id: string };

    const agent = await prisma.agent.findFirst({
      where: applyTenantScope({ id: agentId }, user)
    });

    if (!agent) {
      throw new AppError('Agent not found', 404);
    }

    const links = await prisma.agentTopicLink.findMany({
      where: { agentId },
      orderBy: { displayOrder: 'asc' }
    });

    return {
      status: 'success',
      data: links
    };
  });

  // @route   POST /api/agents/:id/topic-links
  // @desc    Add a topic link for agent (or bulk import from CrawledPages)
  fastify.post('/:id/topic-links', { preHandler: protect }, async (request, reply) => {
    const user = request.user!;
    const { id: agentId } = request.params as { id: string };
    const body = request.body as any;

    const agent = await prisma.agent.findFirst({
      where: applyTenantScope({ id: agentId }, user)
    });

    if (!agent) {
      throw new AppError('Agent not found', 404);
    }

    const tenantId = agent.tenantId;

    if (body.importFromKb) {
      // Bulk import from CrawledPage entries
      const pages = await prisma.crawledPage.findMany({
        where: applyTenantScope({ enabled: true }, user),
        take: body.limit || 5
      });

      const createdLinks = [];
      for (let i = 0; i < pages.length; i++) {
        const p = pages[i];
        const link = await prisma.agentTopicLink.create({
          data: {
            agentId,
            tenantId,
            crawledPageId: p.id,
            title: p.title || p.url.replace(/^https?:\/\//, ''),
            url: p.url,
            displayOrder: i,
            isActive: true
          }
        });
        createdLinks.push(link);
      }

      if (tenantId) TenantConfigCache.invalidate(tenantId);
      return { status: 'success', data: createdLinks };
    }

    if (!body.title || !body.url) {
      throw new AppError('Title and URL are required', 400);
    }

    const link = await prisma.agentTopicLink.create({
      data: {
        agentId,
        tenantId,
        crawledPageId: body.crawledPageId || null,
        title: body.title,
        url: body.url,
        displayOrder: body.displayOrder || 0,
        isActive: body.isActive ?? true
      }
    });

    if (tenantId) TenantConfigCache.invalidate(tenantId);

    return {
      status: 'success',
      data: link
    };
  });

  // @route   DELETE /api/agents/:id/topic-links/:linkId
  // @desc    Delete topic link
  fastify.delete('/:id/topic-links/:linkId', { preHandler: protect }, async (request, reply) => {
    const user = request.user!;
    const { id: agentId, linkId } = request.params as { id: string; linkId: string };

    const agent = await prisma.agent.findFirst({
      where: applyTenantScope({ id: agentId }, user)
    });

    if (!agent) {
      throw new AppError('Agent not found', 404);
    }

    const link = await prisma.agentTopicLink.findFirst({
      where: { id: linkId, agentId }
    });

    if (!link) {
      throw new AppError('Topic link not found', 404);
    }

    await prisma.agentTopicLink.delete({
      where: { id: linkId }
    });

    if (agent.tenantId) TenantConfigCache.invalidate(agent.tenantId);

    return {
      status: 'success',
      message: 'Topic link removed'
    };
  });

  // @route   GET /api/agents/:id/voice-library
  // @desc    Get V3C Voice Library catalog & agent's multi-voice rotation/assignment config (Blueprint Sec 7.2)
  fastify.get('/:id/voice-library', { preHandler: protect }, async (request, reply) => {
    const tenantId = effectiveTenantId(request.user);
    if (!tenantId) throw new AppError('Tenant required', 400);
    const { id: agentId } = request.params as { id: string };

    const state = await VoicePersonaLibraryService.getAgentVoiceLibraryState(tenantId, agentId);
    return {
      status: 'success',
      data: state
    };
  });

  // @route   PUT /api/agents/:id/voice-library
  // @desc    Save agent's Voice Assignment Mode, Rotation Pool, Channel/Time/Segment maps & Shortlist
  fastify.put('/:id/voice-library', { preHandler: protect }, async (request, reply) => {
    const tenantId = effectiveTenantId(request.user);
    if (!tenantId) throw new AppError('Tenant required', 400);
    const { id: agentId } = request.params as { id: string };
    const body = request.body as any;

    const updated = await VoicePersonaLibraryService.saveAgentVoiceAssignment(tenantId, agentId, body);
    return {
      status: 'success',
      message: 'Voice persona assignment and rotation pool updated',
      data: updated
    };
  });

  // @route   POST /api/agents/:id/voice-library/preview
  // @desc    Generate 15-second standardized sample preview via real OpenAI TTS (gpt-4o-mini-tts)
  fastify.post('/:id/voice-library/preview', { preHandler: protect }, async (request, reply) => {
    const tenantId = effectiveTenantId(request.user);
    if (!tenantId) throw new AppError('Tenant required', 400);
    const body = request.body as {
      voiceId: string;
      language?: string;
      pace?: 'slow' | 'normal' | 'fast';
      brandName?: string;
    };

    const preview = await VoicePersonaLibraryService.generateSamplePreview(tenantId, {
      voiceId: body.voiceId || 'shimmer',
      language: body.language || 'English',
      pace: body.pace || 'normal',
      brandName: body.brandName || 'IGI Insurance'
    });

    const { audioBuffer, ...jsonPreview } = preview;

    reply.header('X-TTS-Provider', preview.provider);
    reply.header('X-TTS-Model', preview.model);
    reply.header('X-TTS-Voice', preview.providerVoice);
    reply.header('X-TTS-Key-Source', preview.keySource);
    reply.header('X-Audio-SHA256', preview.audioSha256);

    return {
      status: 'success',
      data: jsonPreview
    };
  });

  // @route   GET /api/agents/:id/voice-library/preview-audio
  // @desc    Stream raw binary audio/mpeg from OpenAI TTS for the selected persona, language, pace & brand
  fastify.get('/:id/voice-library/preview-audio', { preHandler: protect }, async (request, reply) => {
    const tenantId = effectiveTenantId(request.user);
    if (!tenantId) throw new AppError('Tenant required', 400);
    const query = (request.query || {}) as {
      voiceId?: string;
      language?: string;
      pace?: 'slow' | 'normal' | 'fast';
      brandName?: string;
    };

    const preview = await VoicePersonaLibraryService.generateSamplePreview(tenantId, {
      voiceId: query.voiceId || 'shimmer',
      language: query.language || 'English',
      pace: query.pace || 'normal',
      brandName: query.brandName || 'IGI Insurance'
    });

    reply.type(preview.contentType);
    reply.header('X-TTS-Provider', preview.provider);
    reply.header('X-TTS-Model', preview.model);
    reply.header('X-TTS-Voice', preview.providerVoice);
    reply.header('X-TTS-Key-Source', preview.keySource);
    reply.header('X-Audio-SHA256', preview.audioSha256);
    reply.header('X-Audio-Bytes', String(preview.byteLength));
    return reply.send(preview.audioBuffer);
  });

  // @route   POST /api/agents/:id/voice-library/resolve-session
  // @desc    Resolve session voice persona (rotates through pool or applies channel/time/segment rules)
  fastify.post('/:id/voice-library/resolve-session', { preHandler: protect }, async (request, reply) => {
    const tenantId = effectiveTenantId(request.user);
    if (!tenantId) throw new AppError('Tenant required', 400);
    const { id: agentId } = request.params as { id: string };
    const body = (request.body as any) || {};

    const resolved = await VoicePersonaLibraryService.resolveSessionVoicePersona(tenantId, agentId, {
      channel: body.channel,
      hourOfDay: body.hourOfDay !== undefined ? Number(body.hourOfDay) : undefined,
      customerSegment: body.customerSegment
    });

    return {
      status: 'success',
      data: resolved
    };
  });
}
