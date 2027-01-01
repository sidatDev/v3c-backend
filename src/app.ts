import Fastify from 'fastify';
import cors from '@fastify/cors';
import cookie from '@fastify/cookie';
import dotenv from 'dotenv';

// Load environment variables
dotenv.config();

import websocket from '@fastify/websocket';
import multipart from '@fastify/multipart';
import authRoutes from './routes/auth';
import rolesRoutes from './routes/roles';
import dashboardRoutes from './routes/dashboard';
import conversationsRoutes from './routes/conversations';
import contactsRoutes from './routes/contacts';
import widgetRoutes from './routes/widget';
import knowledgeBaseRoutes from './routes/knowledge-base';
import integrationsRoutes from './routes/integrations';
import teamRoutes from './routes/team';
import domainRoutes from './routes/domain';
import accountRoutes from './routes/account';
import notificationsRoutes from './routes/notifications';
import aiSearchRoutes from './routes/ai-search';
import agentsRoutes from './routes/agents';
import inboxRoutes from './routes/inbox';
import aiLogsRoutes from './routes/ai-logs';
import analyticsRoutes from './routes/analytics';
import superAdminRoutes from './routes/super-admin';
import publicRoutes from './routes/public';
import whatsappRoutes from './routes/whatsapp';
import { errorHandler } from './middleware/error';
import { auditLoggerHook } from './middleware/audit';

const app = Fastify({
  logger: false,
});

// 1. Register CORS
const allowedOrigins: (string | RegExp)[] = [
  /^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|172\.\d+\.\d+\.\d+)(:\d+)?$/,
  /\.vercel\.app$/,
  /\.sidattech\.com$/
];

if (process.env.ADMIN_PANEL_URL) {
  allowedOrigins.push(process.env.ADMIN_PANEL_URL.replace(/\/+$/, ''));
}

if (process.env.CORS_ALLOWED_ORIGINS) {
  const extraOrigins = process.env.CORS_ALLOWED_ORIGINS
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  allowedOrigins.push(...extraOrigins);
}

app.register(cors, {
  origin: allowedOrigins,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH']
});

import rateLimit from '@fastify/rate-limit';

// 2. Register Rate Limit, Cookie Parser, Multipart, and WebSocket
app.register(rateLimit, {
  max: 100,
  timeWindow: '1 minute',
  keyGenerator: (req) => {
    const ip = req.headers['x-forwarded-for'] || req.ip;
    const body = (req.body as any) || {};
    const query = (req.query as any) || {};
    const slug = body.slug || query.slug || '';
    return slug ? `${ip}-${slug}` : `${ip}`;
  },
  errorResponseBuilder: (req, context) => ({
    statusCode: 429,
    error: 'Too Many Requests',
    message: `Rate limit exceeded. Try again in ${Math.ceil(context.ttl / 1000)} seconds.`
  })
});

app.register(cookie);
app.register(multipart, { limits: { fileSize: 50 * 1024 * 1024 } }); // 50MB limit
app.register(websocket);

app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body: string, done) => {
  if (!body || body.trim() === '') {
    return done(null, {});
  }
  try {
    return done(null, JSON.parse(body));
  } catch (err: any) {
    return done(err, undefined);
  }
});

app.addHook('onRequest', async (req) => {
  if (req.url.includes('whatsapp')) {
    console.log('[DEBUG] WhatsApp route hit:', req.method, req.url);
  }
});

// 3. Register Global Audit Logger Hook
app.addHook('onResponse', auditLoggerHook);

import billingRoutes from './routes/billing';
import departmentsRoutes from './routes/departments';
import secretsRoutes from './routes/secrets';

import leadsRoutes from './routes/leads';

// 4. Register API Route Plugins
app.register(authRoutes, { prefix: '/api/auth' });
app.register(rolesRoutes, { prefix: '/api/roles' });
app.register(departmentsRoutes, { prefix: '/api/departments' });
app.register(secretsRoutes, { prefix: '/api/secrets' });
app.register(dashboardRoutes, { prefix: '/api/dashboard' });

app.register(conversationsRoutes, { prefix: '/api/conversations' });
app.register(contactsRoutes, { prefix: '/api/contacts' });
app.register(leadsRoutes, { prefix: '/api/leads' });
app.register(widgetRoutes, { prefix: '/api/widget' });
app.register(knowledgeBaseRoutes, { prefix: '/api/kb' });
app.register(integrationsRoutes, { prefix: '/api/integrations' });
app.register(teamRoutes, { prefix: '/api/team' });
app.register(domainRoutes, { prefix: '/api/domain' });
app.register(accountRoutes, { prefix: '/api/account' });
app.register(notificationsRoutes, { prefix: '/api/notifications' });
app.register(aiSearchRoutes, { prefix: '/api/ai-search' });
app.register(agentsRoutes, { prefix: '/api/agents' });
app.register(inboxRoutes, { prefix: '/api/inbox' });
app.register(aiLogsRoutes, { prefix: '/api/ai-logs' });
app.register(analyticsRoutes, { prefix: '/api/analytics' });
app.register(billingRoutes, { prefix: '/api/billing' });
app.register(superAdminRoutes, { prefix: '/api/super-admin' });
app.register(publicRoutes, { prefix: '/api/public' });
app.register(whatsappRoutes, { prefix: '/api/whatsapp' });

// Health Check
app.get('/health', async (request, reply) => {
  return { status: 'ok', timestamp: new Date() };
});

// 5. Global Error Handler
app.setErrorHandler(errorHandler);

export default app;
