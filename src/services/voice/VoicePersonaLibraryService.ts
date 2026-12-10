import { createHash } from 'crypto';
import prisma from '../../lib/prisma';
import { AppError } from '../../middleware/error';
import { TenantConfigCache } from '../cache/TenantConfigCache';
import { ByokRouterService } from '../ai/ByokRouterService';

export type VoiceAssignmentMode =
  | 'FIXED'
  | 'ROTATION_POOL'
  | 'CHANNEL_SPECIFIC'
  | 'TIME_OF_DAY'
  | 'CUSTOMER_SEGMENT';

export type SpeakingPace = 'slow' | 'normal' | 'fast';

export interface VoicePersonaCatalogItem {
  id: string;
  name: string;
  category:
    | 'Professional — Formal'
    | 'Warm — Conversational'
    | 'Empathetic — Calm'
    | 'Consultative — Confident'
    | 'Energetic — Engaging'
    | 'Regional — Localised';
  gender: 'male' | 'female' | 'neutral';
  ageRange: 'Young' | 'Mid' | 'Mature';
  characteristics: string;
  supportedLanguages: string[];
  regionalAddOnLanguages?: string[];
  baseProviderVoice:
    | 'alloy'
    | 'ash'
    | 'ballad'
    | 'coral'
    | 'echo'
    | 'sage'
    | 'shimmer'
    | 'verse'
    | 'marin'
    | 'cedar'
    | 'onyx'
    | 'nova';
  defaultSpeed: number;
  defaultWarmth: number;
}

export interface AgentVoiceAssignmentConfig {
  mode: VoiceAssignmentMode;
  fixedVoiceId: string;
  rotationPoolIds: string[];
  rotationCursor: number;
  channelMap: {
    web_voice: string;
    outbound_campaign: string;
    whatsapp_voice: string;
  };
  timeWindowMap: {
    morningVoiceId: string; // 09:00 - 13:00
    afternoonEveningVoiceId: string; // 13:00 - 20:00
    afterHoursVoiceId: string; // 20:00 - 09:00
  };
  segmentMap: {
    premium: string;
    standard: string;
  };
  shortlistedVoiceIds: string[];
  customBrandName: string;
}

/**
 * Languages natively supported by OpenAI `gpt-4o-mini-tts`.
 * Regional Pakistani languages (Sindhi, Punjabi, Pashto) require a dedicated Regional TTS Add-on provider
 * and are explicitly rejected with HTTP 422 rather than silently faked.
 */
export const OPENAI_TTS_SUPPORTED_LANGUAGES = new Set(['English', 'Urdu', 'Arabic']);

export const V3C_VOICE_LIBRARY: VoicePersonaCatalogItem[] = [
  {
    id: 'shimmer',
    name: 'Shimmer (Amina)',
    category: 'Professional — Formal',
    gender: 'female',
    ageRange: 'Mid',
    characteristics: 'Clear, authoritative, measured. Suited for policy servicing, compliance & banking.',
    supportedLanguages: ['English', 'Urdu'],
    baseProviderVoice: 'shimmer',
    defaultSpeed: 1.0,
    defaultWarmth: 0.55,
  },
  {
    id: 'onyx',
    name: 'Onyx (Tariq)',
    category: 'Professional — Formal',
    gender: 'male',
    ageRange: 'Mature',
    characteristics: 'Deep, executive, reassuringly formal. Ideal for corporate & institutional inquiries.',
    supportedLanguages: ['English', 'Urdu', 'Arabic'],
    baseProviderVoice: 'onyx',
    defaultSpeed: 0.95,
    defaultWarmth: 0.5,
  },
  {
    id: 'alloy',
    name: 'Alloy (Sana)',
    category: 'Warm — Conversational',
    gender: 'female',
    ageRange: 'Young',
    characteristics: 'Friendly, approachable, natural cadence. Suited for FAQ, triage & general support.',
    supportedLanguages: ['English', 'Urdu'],
    baseProviderVoice: 'alloy',
    defaultSpeed: 1.0,
    defaultWarmth: 0.75,
  },
  {
    id: 'echo',
    name: 'Echo (Bilal)',
    category: 'Warm — Conversational',
    gender: 'male',
    ageRange: 'Mid',
    characteristics: 'Balanced, conversational warmth. Ideal for everyday customer assistance.',
    supportedLanguages: ['English', 'Urdu'],
    baseProviderVoice: 'echo',
    defaultSpeed: 1.0,
    defaultWarmth: 0.7,
  },
  {
    id: 'sage',
    name: 'Sage (Zainab)',
    category: 'Empathetic — Calm',
    gender: 'female',
    ageRange: 'Mid',
    characteristics: 'Soft, reassuring, patient. Designed for claims triage, complaints & sensitive topics.',
    supportedLanguages: ['English', 'Urdu'],
    baseProviderVoice: 'sage',
    defaultSpeed: 0.92,
    defaultWarmth: 0.85,
  },
  {
    id: 'ballad',
    name: 'Ballad (Hamza)',
    category: 'Empathetic — Calm',
    gender: 'male',
    ageRange: 'Mid',
    characteristics: 'Smooth, unhurried, de-escalating tone for medical & motor claims assistance.',
    supportedLanguages: ['English', 'Urdu'],
    baseProviderVoice: 'ballad',
    defaultSpeed: 0.95,
    defaultWarmth: 0.8,
  },
  {
    id: 'coral',
    name: 'Coral (Mehreen)',
    category: 'Consultative — Confident',
    gender: 'female',
    ageRange: 'Mid',
    characteristics: 'Persuasive, knowledgeable, engaging. Suited for pre-sales & wealth/takaful advisory.',
    supportedLanguages: ['English', 'Urdu'],
    baseProviderVoice: 'coral',
    defaultSpeed: 1.02,
    defaultWarmth: 0.7,
  },
  {
    id: 'cedar',
    name: 'Cedar (Kamran)',
    category: 'Consultative — Confident',
    gender: 'male',
    ageRange: 'Mature',
    characteristics: 'Confident, articulate advisor persona for investment & enterprise consultations.',
    supportedLanguages: ['English', 'Urdu'],
    baseProviderVoice: 'cedar',
    defaultSpeed: 1.0,
    defaultWarmth: 0.65,
  },
  {
    id: 'nova',
    name: 'Nova (Hira)',
    category: 'Energetic — Engaging',
    gender: 'female',
    ageRange: 'Young',
    characteristics: 'Upbeat, dynamic, enthusiastic. Suited for outbound campaigns, promotions & welcome calls.',
    supportedLanguages: ['English', 'Urdu'],
    baseProviderVoice: 'nova',
    defaultSpeed: 1.08,
    defaultWarmth: 0.75,
  },
  {
    id: 'verse',
    name: 'Verse (Daniyal)',
    category: 'Energetic — Engaging',
    gender: 'male',
    ageRange: 'Young',
    characteristics: 'Dynamic, crisp delivery for proactive renewal reminders & product launches.',
    supportedLanguages: ['English', 'Urdu'],
    baseProviderVoice: 'verse',
    defaultSpeed: 1.05,
    defaultWarmth: 0.68,
  },
  {
    id: 'marin',
    name: 'Marin (Marvi — Regional)',
    category: 'Regional — Localised',
    gender: 'female',
    ageRange: 'Mid',
    characteristics: 'South Asian Urdu/English cadence; regional Sindhi/Punjabi requires Regional TTS Add-on.',
    supportedLanguages: ['English', 'Urdu'],
    regionalAddOnLanguages: ['Sindhi', 'Punjabi'],
    baseProviderVoice: 'marin',
    defaultSpeed: 0.98,
    defaultWarmth: 0.82,
  },
  {
    id: 'ash',
    name: 'Ash (Sheraz — Regional)',
    category: 'Regional — Localised',
    gender: 'male',
    ageRange: 'Mid',
    characteristics: 'Expressive Urdu/Arabic/English cadence; Pashto/Punjabi requires Regional TTS Add-on.',
    supportedLanguages: ['English', 'Urdu', 'Arabic'],
    regionalAddOnLanguages: ['Pashto', 'Punjabi'],
    baseProviderVoice: 'ash',
    defaultSpeed: 0.98,
    defaultWarmth: 0.78,
  },
];

interface CachedTtsEntry {
  cacheKey: string;
  audioBuffer: Buffer;
  audioSha256: string;
  byteLength: number;
  contentType: 'audio/mpeg';
  createdAt: number;
}

const TTS_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const TTS_CACHE_MAX_ITEMS = 60;
const ttsPreviewCache = new Map<string, CachedTtsEntry>();

export class VoicePersonaLibraryService {
  static getLibraryCatalog(): VoicePersonaCatalogItem[] {
    return V3C_VOICE_LIBRARY;
  }

  static clearTtsCache(): void {
    ttsPreviewCache.clear();
  }

  static computeTtsCacheKey(params: {
    tenantId: string;
    keySource: string;
    model: string;
    providerVoice: string;
    language: string;
    pace: SpeakingPace;
    speed: number;
    brandName: string;
    fullScript: string;
  }): string {
    return createHash('sha256')
      .update(
        [
          params.tenantId,
          params.keySource,
          params.model,
          params.providerVoice,
          params.language,
          params.pace,
          params.speed.toFixed(2),
          params.brandName.trim(),
          params.fullScript,
        ].join('|')
      )
      .digest('hex');
  }

  static normalizeConfig(agentVoice: string, rawSettings: any, tenantName = 'IGI Insurance'): AgentVoiceAssignmentConfig {
    const existing = rawSettings?.voiceAssignment || {};
    const fixedVoiceId = existing.fixedVoiceId || agentVoice || 'shimmer';
    const rotationPoolIds =
      Array.isArray(existing.rotationPoolIds) && existing.rotationPoolIds.length > 0
        ? existing.rotationPoolIds
        : [fixedVoiceId, 'echo', 'coral'];

    return {
      mode: existing.mode || 'FIXED',
      fixedVoiceId,
      rotationPoolIds,
      rotationCursor: typeof existing.rotationCursor === 'number' ? existing.rotationCursor : 0,
      channelMap: {
        web_voice: existing.channelMap?.web_voice || fixedVoiceId,
        outbound_campaign: existing.channelMap?.outbound_campaign || 'nova',
        whatsapp_voice: existing.channelMap?.whatsapp_voice || 'alloy',
      },
      timeWindowMap: {
        morningVoiceId: existing.timeWindowMap?.morningVoiceId || 'nova',
        afternoonEveningVoiceId: existing.timeWindowMap?.afternoonEveningVoiceId || 'shimmer',
        afterHoursVoiceId: existing.timeWindowMap?.afterHoursVoiceId || 'sage',
      },
      segmentMap: {
        premium: existing.segmentMap?.premium || 'onyx',
        standard: existing.segmentMap?.standard || 'alloy',
      },
      shortlistedVoiceIds: Array.isArray(existing.shortlistedVoiceIds)
        ? existing.shortlistedVoiceIds
        : [fixedVoiceId, 'coral'],
      customBrandName: existing.customBrandName || tenantName,
    };
  }

  static async getAgentVoiceLibraryState(tenantId: string, agentId: string) {
    const agent = await prisma.agent.findFirst({
      where: { id: agentId, tenantId },
      include: { Tenant: { select: { name: true } } },
    });

    if (!agent) {
      throw new AppError('Agent not found for this tenant', 404);
    }

    const assignment = this.normalizeConfig(
      agent.voice || 'shimmer',
      agent.voiceSettings,
      agent.Tenant?.name || 'IGI Insurance'
    );

    return {
      agentId: agent.id,
      agentName: agent.name,
      catalog: V3C_VOICE_LIBRARY,
      supportedTtsLanguages: Array.from(OPENAI_TTS_SUPPORTED_LANGUAGES),
      regionalAddOnLanguages: ['Sindhi', 'Punjabi', 'Pashto'],
      assignment,
    };
  }

  static async saveAgentVoiceAssignment(
    tenantId: string,
    agentId: string,
    input: Partial<AgentVoiceAssignmentConfig>
  ) {
    const agent = await prisma.agent.findFirst({
      where: { id: agentId, tenantId },
      include: { Tenant: { select: { name: true } } },
    });

    if (!agent) {
      throw new AppError('Agent not found for this tenant', 404);
    }

    const current = this.normalizeConfig(
      agent.voice || 'shimmer',
      agent.voiceSettings,
      agent.Tenant?.name || 'IGI Insurance'
    );

    const validIds = new Set(V3C_VOICE_LIBRARY.map((v) => v.id));
    const nextFixed =
      input.fixedVoiceId && validIds.has(input.fixedVoiceId) ? input.fixedVoiceId : current.fixedVoiceId;

    const nextPool = Array.isArray(input.rotationPoolIds)
      ? input.rotationPoolIds.filter((id) => validIds.has(id))
      : current.rotationPoolIds;

    if ((input.mode || current.mode) === 'ROTATION_POOL' && nextPool.length === 0) {
      throw new AppError('Rotation Pool requires at least 1 selected voice persona', 400);
    }

    const updatedAssignment: AgentVoiceAssignmentConfig = {
      mode: input.mode || current.mode,
      fixedVoiceId: nextFixed,
      rotationPoolIds: nextPool.length > 0 ? nextPool : [nextFixed],
      rotationCursor: typeof input.rotationCursor === 'number' ? input.rotationCursor : current.rotationCursor,
      channelMap: {
        web_voice: input.channelMap?.web_voice || current.channelMap.web_voice,
        outbound_campaign: input.channelMap?.outbound_campaign || current.channelMap.outbound_campaign,
        whatsapp_voice: input.channelMap?.whatsapp_voice || current.channelMap.whatsapp_voice,
      },
      timeWindowMap: {
        morningVoiceId: input.timeWindowMap?.morningVoiceId || current.timeWindowMap.morningVoiceId,
        afternoonEveningVoiceId:
          input.timeWindowMap?.afternoonEveningVoiceId || current.timeWindowMap.afternoonEveningVoiceId,
        afterHoursVoiceId: input.timeWindowMap?.afterHoursVoiceId || current.timeWindowMap.afterHoursVoiceId,
      },
      segmentMap: {
        premium: input.segmentMap?.premium || current.segmentMap.premium,
        standard: input.segmentMap?.standard || current.segmentMap.standard,
      },
      shortlistedVoiceIds: Array.isArray(input.shortlistedVoiceIds)
        ? input.shortlistedVoiceIds.filter((id) => validIds.has(id))
        : current.shortlistedVoiceIds,
      customBrandName: (input.customBrandName ?? current.customBrandName).trim() || 'IGI Insurance',
    };

    const resolvedPrimaryPersona =
      V3C_VOICE_LIBRARY.find((v) => v.id === updatedAssignment.fixedVoiceId) || V3C_VOICE_LIBRARY[0];

    const existingSettings = (agent.voiceSettings as Record<string, any>) || {};
    const nextVoiceSettings = {
      ...existingSettings,
      gender: resolvedPrimaryPersona.gender === 'female' ? 'female' : 'male',
      voiceAssignment: updatedAssignment,
    };

    await prisma.agent.update({
      where: { id: agent.id },
      data: {
        voice: updatedAssignment.fixedVoiceId,
        voiceSettings: nextVoiceSettings as any,
        updatedAt: new Date(),
      },
    });

    TenantConfigCache.invalidate(tenantId);

    return updatedAssignment;
  }

  static async resolveSessionVoicePersona(
    tenantId: string,
    agentId: string,
    context: {
      channel?: 'web_voice' | 'outbound_campaign' | 'whatsapp_voice';
      hourOfDay?: number;
      customerSegment?: 'premium' | 'standard';
    } = {}
  ) {
    const agent = await prisma.agent.findFirst({
      where: { id: agentId, tenantId },
      include: { Tenant: { select: { name: true } } },
    });

    if (!agent) {
      throw new AppError('Agent not found for this tenant', 404);
    }

    const assignment = this.normalizeConfig(
      agent.voice || 'shimmer',
      agent.voiceSettings,
      agent.Tenant?.name || 'IGI Insurance'
    );

    let resolvedVoiceId = assignment.fixedVoiceId;
    let resolutionReason = 'Fixed default persona assigned to agent';

    if (assignment.mode === 'ROTATION_POOL') {
      const pool = assignment.rotationPoolIds.length > 0 ? assignment.rotationPoolIds : [assignment.fixedVoiceId];
      const index = assignment.rotationCursor % pool.length;
      resolvedVoiceId = pool[index];
      const nextCursor = (assignment.rotationCursor + 1) % pool.length;

      const existingSettings = (agent.voiceSettings as Record<string, any>) || {};
      await prisma.agent.update({
        where: { id: agent.id },
        data: {
          voiceSettings: {
            ...existingSettings,
            voiceAssignment: {
              ...assignment,
              rotationCursor: nextCursor,
            },
          } as any,
        },
      });

      resolutionReason = `Rotation Pool session slot #${index + 1} of ${pool.length} (next cursor -> ${nextCursor})`;
    } else if (assignment.mode === 'CHANNEL_SPECIFIC') {
      const ch = context.channel || 'web_voice';
      resolvedVoiceId = assignment.channelMap[ch] || assignment.fixedVoiceId;
      resolutionReason = `Channel-Specific mapping for channel '${ch}'`;
    } else if (assignment.mode === 'TIME_OF_DAY') {
      const hour = typeof context.hourOfDay === 'number' ? context.hourOfDay : new Date().getHours();
      if (hour >= 9 && hour < 13) {
        resolvedVoiceId = assignment.timeWindowMap.morningVoiceId;
        resolutionReason = `Time-of-Day morning window (09:00–13:00, hour=${hour})`;
      } else if (hour >= 13 && hour < 20) {
        resolvedVoiceId = assignment.timeWindowMap.afternoonEveningVoiceId;
        resolutionReason = `Time-of-Day afternoon/evening window (13:00–20:00, hour=${hour})`;
      } else {
        resolvedVoiceId = assignment.timeWindowMap.afterHoursVoiceId;
        resolutionReason = `Time-of-Day after-hours calm window (20:00–09:00, hour=${hour})`;
      }
    } else if (assignment.mode === 'CUSTOMER_SEGMENT') {
      const seg = context.customerSegment || 'standard';
      resolvedVoiceId = assignment.segmentMap[seg] || assignment.fixedVoiceId;
      resolutionReason = `Customer-Segment mapping for '${seg}' tier`;
    }

    const persona = V3C_VOICE_LIBRARY.find((v) => v.id === resolvedVoiceId) || V3C_VOICE_LIBRARY[0];

    return {
      mode: assignment.mode,
      resolvedVoiceId: persona.id,
      persona,
      resolutionReason,
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Generates a real OpenAI TTS (`gpt-4o-mini-tts`) 15-second standardized sample preview.
   * - Validates `voiceId` against the 12 catalog personas (no silent fallback to default voice).
   * - Validates `language` against `OPENAI_TTS_SUPPORTED_LANGUAGES` (rejects unsupported regional languages with 422).
   * - Resolves tenant BYOK `OPENAI_API_KEY` (AES-256-GCM) with fallback to platform `OPENAI_API_KEY`.
   * - Injects custom brand name into all 3 script stages (`Greeting`, `Question Handling`, `Closing`).
   * - Applies real speaking speed (`slow` = 0.80x, `normal` = 1.00x, `fast` = 1.25x) and delivery instructions.
   */
  static async generateSamplePreview(
    tenantId: string,
    params: {
      voiceId: string;
      language?: string;
      pace?: SpeakingPace;
      brandName?: string;
    }
  ) {
    const requestedVoiceId = (params.voiceId || '').trim().toLowerCase();
    const persona = V3C_VOICE_LIBRARY.find((v) => v.id === requestedVoiceId);
    if (!persona) {
      throw new AppError(
        `Unsupported voice persona '${params.voiceId}'. Supported personas: ${V3C_VOICE_LIBRARY.map((v) => v.id).join(', ')}`,
        400
      );
    }

    const language = (params.language || 'English').trim();
    if (!OPENAI_TTS_SUPPORTED_LANGUAGES.has(language)) {
      throw new AppError(
        `Language '${language}' is not natively supported by OpenAI gpt-4o-mini-tts. Supported languages for live OpenAI TTS preview are: ${Array.from(
          OPENAI_TTS_SUPPORTED_LANGUAGES
        ).join(', ')}. Activate a Regional Language TTS Add-on provider to synthesize ${language}.`,
        422
      );
    }

    const pace: SpeakingPace =
      params.pace === 'slow' || params.pace === 'fast' || params.pace === 'normal'
        ? params.pace
        : 'normal';
    const brand = (params.brandName || 'IGI Insurance').trim() || 'IGI Insurance';

    const paceMultiplier = pace === 'slow' ? 0.80 : pace === 'fast' ? 1.25 : 1.0;

    const scriptsByLang: Record<
      string,
      { greeting: string; questionHandling: string; closing: string }
    > = {
      English: {
        greeting: `Assalam-o-Alaikum and welcome to ${brand}. My name is ${persona.name.split(' ')[0]}, your virtual specialist.`,
        questionHandling: `I have verified your ${brand} policy record in real time and can confirm your renewal coverage is active with zero pending claims.`,
        closing: `Thank you for choosing ${brand}. Please let me know if I can assist you with anything else today.`,
      },
      Urdu: {
        greeting: `السلام علیکم اور ${brand} میں خوش آمدید۔ میں آپ کا ورچوئل اسسٹنٹ بول رہا ہوں۔`,
        questionHandling: `میں نے آپ کے ${brand} پالیسی ریکارڈ کی تصدیق کر لی ہے اور آپ کی تجدید مکمل طور پر فعال ہے۔`,
        closing: `${brand} کا انتخاب کرنے کا شکریہ۔ کیا میں آج آپ کی مزید کوئی مدد کر سکتا ہوں؟`,
      },
      Arabic: {
        greeting: `السلام عليكم ومرحباً بكم في ${brand}. أنا المساعد الذكي الخاص بكم.`,
        questionHandling: `لقد تحققت من وثيقة التأمين الخاصة بكم لدى ${brand} ويمكنني تأكيد سريان التغطية بالكامل.`,
        closing: `شكراً لاختياركم ${brand}. هل يمكنني مساعدتكم في أي استفسار آخر اليوم؟`,
      },
    };

    if (language === 'Urdu' && persona.gender === 'female') {
      scriptsByLang.Urdu = {
        greeting: `السلام علیکم اور ${brand} میں خوش آمدید۔ میں آپ کی ورچوئل اسسٹنٹ بول رہی ہوں۔`,
        questionHandling: `میں نے آپ کے ${brand} پالیسی ریکارڈ کی تصدیق کر لی ہے اور آپ کی تجدید مکمل طور پر فعال ہے۔`,
        closing: `${brand} کا انتخاب کرنے کا شکریہ۔ کیا میں آج آپ کی مزید کوئی مدد کر سکتی ہوں؟`,
      };
    }

    const segments = scriptsByLang[language];
    const fullScript = `${segments.greeting} ${segments.questionHandling} ${segments.closing}`;

    // Resolve OpenAI TTS client via BYOK Vault (AES-256-GCM) with Platform fallback
    const routed = await ByokRouterService.resolveTtsClient(tenantId);

    const cacheKey = this.computeTtsCacheKey({
      tenantId,
      keySource: routed.keySource,
      model: routed.model,
      providerVoice: persona.baseProviderVoice,
      language,
      pace,
      speed: paceMultiplier,
      brandName: brand,
      fullScript,
    });

    const cached = ttsPreviewCache.get(cacheKey);
    if (cached && Date.now() - cached.createdAt < TTS_CACHE_TTL_MS) {
      return {
        voiceId: persona.id,
        providerVoice: persona.baseProviderVoice,
        personaName: persona.name,
        category: persona.category,
        gender: persona.gender,
        language,
        pace,
        paceMultiplier,
        durationSeconds: 15,
        brandNameInjected: brand,
        provider: 'openai',
        model: routed.model,
        keySource: routed.keySource,
        cacheHit: true,
        cacheKey,
        audioSha256: cached.audioSha256,
        byteLength: cached.byteLength,
        contentType: cached.contentType,
        segments: [
          { stage: '00s – 05s: Greeting', text: segments.greeting },
          { stage: '05s – 11s: Question Handling', text: segments.questionHandling },
          { stage: '11s – 15s: Closing', text: segments.closing },
        ],
        fullScript,
        audioPreviewDataUri: `data:audio/mpeg;base64,${cached.audioBuffer.toString('base64')}`,
        audioBuffer: cached.audioBuffer,
      };
    }

    const paceInstruction =
      pace === 'slow'
        ? 'Speak at a noticeably slow, unhurried, deliberate pace with clear pauses between sentences.'
        : pace === 'fast'
        ? 'Speak at a brisk, fast, energetic, upbeat pace.'
        : 'Speak at a natural, balanced conversational pace.';

    const voiceInstructions = `Persona: ${persona.name} (${persona.category}). Tone characteristics: ${persona.characteristics} Language: ${language}. ${paceInstruction} Clearly pronounce the brand name "${brand}".`;

    try {
      const response = await routed.client.audio.speech.create({
        model: routed.model,
        voice: persona.baseProviderVoice,
        input: fullScript,
        speed: paceMultiplier,
        instructions: voiceInstructions,
        response_format: 'mp3',
      });

      const arrayBuffer = await response.arrayBuffer();
      const audioBuffer = Buffer.from(arrayBuffer);

      if (!audioBuffer || audioBuffer.length < 256) {
        throw new AppError('OpenAI TTS returned an empty or truncated audio payload.', 502);
      }

      const audioSha256 = createHash('sha256').update(audioBuffer).digest('hex');

      if (ttsPreviewCache.size >= TTS_CACHE_MAX_ITEMS) {
        const oldestKey = ttsPreviewCache.keys().next().value;
        if (oldestKey) ttsPreviewCache.delete(oldestKey);
      }

      ttsPreviewCache.set(cacheKey, {
        cacheKey,
        audioBuffer,
        audioSha256,
        byteLength: audioBuffer.length,
        contentType: 'audio/mpeg',
        createdAt: Date.now(),
      });

      return {
        voiceId: persona.id,
        providerVoice: persona.baseProviderVoice,
        personaName: persona.name,
        category: persona.category,
        gender: persona.gender,
        language,
        pace,
        paceMultiplier,
        durationSeconds: 15,
        brandNameInjected: brand,
        provider: 'openai',
        model: routed.model,
        keySource: routed.keySource,
        cacheHit: false,
        cacheKey,
        audioSha256,
        byteLength: audioBuffer.length,
        contentType: 'audio/mpeg' as const,
        segments: [
          { stage: '00s – 05s: Greeting', text: segments.greeting },
          { stage: '05s – 11s: Question Handling', text: segments.questionHandling },
          { stage: '11s – 15s: Closing', text: segments.closing },
        ],
        fullScript,
        audioPreviewDataUri: `data:audio/mpeg;base64,${audioBuffer.toString('base64')}`,
        audioBuffer,
      };
    } catch (err: any) {
      if (err instanceof AppError) {
        throw err;
      }

      const status = err?.status || err?.statusCode || 502;
      const rawMessage = String(err?.error?.message || err?.message || 'OpenAI TTS request failed');
      // Redact any accidental sk-... substring from provider error messages
      const safeMessage = rawMessage.replace(/sk-[a-zA-Z0-9_-]+/g, 'sk-***REDACTED***');

      console.error(
        `[VoicePersonaLibraryService] OpenAI TTS failure (tenant=${tenantId}, voice=${persona.baseProviderVoice}, keySource=${routed.keySource}, status=${status}): ${safeMessage}`
      );

      if (status === 401) {
        throw new AppError(
          `OpenAI TTS authentication failed (401) using ${routed.keySource}. Please verify your OPENAI_API_KEY in the BYOK Vault or platform environment.`,
          401
        );
      }
      if (status === 429) {
        throw new AppError(
          `OpenAI TTS rate limit or quota exceeded (429) using ${routed.keySource}: ${safeMessage}`,
          429
        );
      }
      if (status === 400) {
        throw new AppError(`OpenAI TTS rejected request parameters (400): ${safeMessage}`, 400);
      }

      throw new AppError(`OpenAI TTS synthesis failed (${status}): ${safeMessage}`, status >= 400 && status < 600 ? status : 502);
    }
  }
}
