import { FastifyInstance, FastifyPluginOptions } from 'fastify';
import crypto from 'crypto';
import { ChannelGateway, V3CMessage } from '../services/gateway/ChannelGateway';
import { WhatsAppSenderService } from '../services/whatsapp/WhatsAppSenderService';
import { WhatsAppSessionService, WhatsAppSessionContext } from '../services/whatsapp/WhatsAppSessionService';
import { ChatService } from '../services/ai/ChatService';
import { OrchestratorService } from '../services/orchestrator/OrchestratorService';
import { ScopeGuard } from '../services/orchestrator/ScopeGuard';
import { prismaAuth } from '../lib/prisma';
import { createScopedPrismaClient, ScopedPrismaClient } from '../lib/prismaScoped';

// 5-minute in-memory deduplication cache for Meta message IDs
const DEDUP_TTL_MS = 5 * 60 * 1000;
const processedMessageIds = new Map<string, number>();

function isDuplicateAndMark(messageId: string): boolean {
  const now = Date.now();

  // Periodically sweep expired entries if map grows
  if (processedMessageIds.size > 1000) {
    for (const [id, expiresAt] of processedMessageIds.entries()) {
      if (expiresAt < now) {
        processedMessageIds.delete(id);
      }
    }
  }

  const existingExpires = processedMessageIds.get(messageId);
  if (existingExpires && existingExpires > now) {
    return true;
  }

  processedMessageIds.set(messageId, now + DEDUP_TTL_MS);
  return false;
}

function verifyMetaSignature(rawBody: string | undefined, signatureHeader: string | undefined, secret: string | undefined): boolean {
  if (!signatureHeader || !secret) return false;
  const bodyStr = rawBody || '';
  const hash = crypto.createHmac('sha256', secret).update(bodyStr).digest('hex');
  const expected = `sha256=${hash}`;
  if (signatureHeader.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(signatureHeader), Buffer.from(expected));
}

interface PendingReplyTask {
  messageId: string;
  from: string;
  text: string;
  sessionCtx: WhatsAppSessionContext | null;
  v3cMessage: V3CMessage;
  scopedPrisma: ScopedPrismaClient;
}

export default async function whatsappRoutes(fastify: FastifyInstance, options: FastifyPluginOptions) {
  // Capture raw body for cryptographic webhook signature verification
  fastify.addHook('preParsing', async (request: any, reply, payload) => {
    const chunks: Buffer[] = [];
    payload.on('data', (chunk: any) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    payload.on('end', () => {
      request.rawBody = Buffer.concat(chunks).toString('utf8');
    });
    return payload;
  });

  // @route   GET /api/whatsapp/webhook
  // @desc    Meta Webhook Verification Handshake
  fastify.get('/webhook', async (request, reply) => {
    try {
      const query = (request.query || {}) as Record<string, string | undefined>;
      const mode = query['hub.mode'];
      const token = query['hub.verify_token'];
      const challenge = query['hub.challenge'];

      const expectedToken = process.env.WHATSAPP_VERIFY_TOKEN;

      if (mode === 'subscribe' && token && expectedToken && token === expectedToken) {
        return reply.status(200).type('text/plain').send(challenge || '');
      }

      return reply.status(403).type('text/plain').send('Forbidden');
    } catch (err: any) {
      return reply.status(403).type('text/plain').send('Forbidden');
    }
  });

  // @route   POST /api/whatsapp/webhook
  // @desc    Meta Cloud API Incoming Message Receiver with Instant 200 and Background AI Reply
  fastify.post('/webhook', async (request, reply) => {
    const signature = request.headers['x-hub-signature-256'] as string | undefined;
    const appSecret = process.env.WHATSAPP_APP_SECRET;
    const rawBody = (request as any).rawBody || (typeof request.body === 'string' ? request.body : JSON.stringify(request.body));

    // Mandatory Security Gate: Verify Meta HMAC signature before any event parsing or DB lookups
    if (appSecret && !verifyMetaSignature(rawBody, signature, appSecret)) {
      console.warn('[WHATSAPP WEBHOOK] Rejected: Invalid or missing Meta HMAC signature');
      return reply.status(401).send({ error: 'Unauthorized: Invalid webhook signature' });
    }

    const pendingTasks: PendingReplyTask[] = [];

    try {
      const body = request.body as any;

      if (body && Array.isArray(body.entry)) {
        for (const entry of body.entry) {
          if (!entry || !Array.isArray(entry.changes)) continue;

          for (const change of entry.changes) {
            const value = change?.value;
            if (!value) continue;

            const phoneNumberId = value.metadata?.phone_number_id;
            const messages = value.messages;

            // Mandatory Security Gate: Verify destination business identifier matches registered configuration
            const expectedPhoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
            if (!phoneNumberId || (expectedPhoneId && phoneNumberId !== expectedPhoneId)) {
              console.warn(`[WHATSAPP WEBHOOK] Rejected unmapped business ID: ${phoneNumberId}`);
              continue;
            }

            // Resolve target tenant via least-privileged prismaAuth
            const defaultSlug = process.env.WHATSAPP_DEFAULT_TENANT_SLUG || 'test-company-a';
            const tenant = await prismaAuth.tenant.findFirst({
              where: { slug: defaultSlug, status: 'active' },
              select: { id: true, slug: true, status: true }
            });

            if (!tenant) {
              console.warn(`[WHATSAPP WEBHOOK] No active tenant found for slug: ${defaultSlug}`);
              continue;
            }

            // Instantiate scoped client under restricted PUBLIC_WIDGET role
            const scopedPrisma = createScopedPrismaClient({
              tenantId: tenant.id,
              roleLevel: 'PUBLIC_WIDGET'
            });

            if (Array.isArray(messages)) {
              for (const message of messages) {
                // Ignore non-text types (audio, image, status, echoes)
                if (message?.type === 'text' && message.text?.body && message.id) {
                  // Deduplication check: skip if already processed within TTL
                  if (isDuplicateAndMark(message.id)) {
                    console.log(`[WHATSAPP DEDUP] Skipping duplicate message ID: ${message.id}`);
                    continue;
                  }

                  const from = message.from || 'unknown';
                  const textBody = message.text.body;

                  // Resolve tenant, visitor, and persistent session under verified scoped client
                  let sessionCtx: WhatsAppSessionContext | null = null;
                  try {
                    sessionCtx = await WhatsAppSessionService.resolveWhatsAppSession(scopedPrisma, from, tenant.id);
                  } catch (sessionErr: any) {
                    console.error('[WHATSAPP] Failed to resolve session for sender:', from, sessionErr?.message || sessionErr);
                  }

                  if (!sessionCtx) continue;

                  const tenantId = tenant.id;
                  const sessionId = sessionCtx.session?.id ? String(sessionCtx.session.id) : `${phoneNumberId}:${from}`;

                  // Observation ingestion via ChannelGateway
                  let ingestedMsg: V3CMessage | null = null;
                  try {
                    ingestedMsg = ChannelGateway.ingest({
                      channel: 'whatsapp',
                      tenantId,
                      sessionId,
                      content: textBody,
                      language: 'unknown',
                      metadata: {
                        type: message.type,
                        from: message.from,
                        messageId: message.id,
                        timestamp: message.timestamp,
                      },
                    });
                  } catch (gwErr: any) {
                    console.error('[WHATSAPP GATEWAY ERROR]', gwErr?.message || gwErr);
                  }

                  const v3cMessage: V3CMessage = ingestedMsg || {
                    messageId: message.id,
                    channel: 'whatsapp',
                    tenantId,
                    sessionId,
                    language: 'unknown',
                    content: textBody,
                    metadata: {
                      type: message.type,
                      from: message.from,
                      messageId: message.id,
                      timestamp: message.timestamp,
                    },
                    receivedAt: new Date().toISOString(),
                  };

                  pendingTasks.push({
                    messageId: message.id,
                    from,
                    text: textBody,
                    sessionCtx,
                    v3cMessage,
                    scopedPrisma,
                  });
                }
              }
            }
          }
        }
      }
    } catch (err: any) {
      console.error('[WHATSAPP WEBHOOK ERROR]', err?.message || err);
    }

    // Always reply 200 with { success: true } immediately, before any AI processing
    reply.status(200).send({ success: true });

    // Background asynchronous AI reply loop (runs after 200 is sent)
    if (pendingTasks.length > 0) {
      setImmediate(async () => {
        for (const task of pendingTasks) {
          try {
            // a. Mark message as read so user sees blue ticks
            await WhatsAppSenderService.markAsRead(task.messageId);

            if (!task.sessionCtx || !task.sessionCtx.tenant) {
              console.error(`[WHATSAPP] reply failed: no tenant resolved for sender ${task.from}`);
              continue;
            }

            // Orchestrator Scope Gate
            const decision = await OrchestratorService.decide(task.v3cMessage);
            if (!decision.approved) {
              // If rejected: send REFUSAL_TEXT via WhatsAppSenderService.sendLongText. Skip ChatService entirely.
              await WhatsAppSenderService.sendLongText(task.from, ScopeGuard.REFUSAL_TEXT);
              console.log(`[WHATSAPP] sent refusal to ${task.from} for message id ${task.messageId} (reason: ${decision.reason})`);
              continue;
            }

            // Orchestrator Dynamic Agent Routing
            let routedAgentId = task.sessionCtx.agent?.id;
            try {
              const routing = await OrchestratorService.routeMessage(
                task.sessionCtx.tenant.id,
                task.text,
                task.sessionCtx.session?.id ? String(task.sessionCtx.session.id) : undefined,
                task.from
              );
              if (routing?.agentId) {
                routedAgentId = routing.agentId;
              }
            } catch (routeErr: any) {
              console.warn('[ROUTING_FALLBACK] WhatsApp Orchestrator routeMessage failed, using default agent:', routeErr?.message || routeErr);
            }

            // b. If approved: Run ChatService RAG pipeline passing the verified scoped database client
            const chatResult = await ChatService.processMessage({
              sessionId: Number(task.sessionCtx.session.id),
              slug: task.sessionCtx.tenant.slug,
              agentId: routedAgentId,
              message: task.text,
              language: 'unknown',
              dbClient: task.scopedPrisma,
            });

            const replyText = chatResult.reply;

            // c. Send outbound response via WhatsAppSenderService
            await WhatsAppSenderService.sendLongText(task.from, replyText);

            // d. Structured log
            console.log(`[WHATSAPP] reply sent with message id ${task.messageId} to ${task.from}`);
          } catch (replyErr: any) {
            console.error(`[WHATSAPP] reply failed for message id ${task.messageId}:`, replyErr?.message || replyErr);
          }
        }
      });
    }
  });
}
