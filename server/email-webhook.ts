import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { isGeminiConfigured } from './ai.ts';
import { constantTimeHeaderMatch } from './auth.ts';
import { ensureInitialized, recordAuditLog } from './db.ts';
import {
  acquireDbGeminiLease,
  getActiveGeminiCooldown,
  ingestEmailBatchWithBudget,
  ingestEmailCandidatesWithBudget,
  parseEmailAlertContent,
  recordGeminiQuotaCooldown,
  sanitizeAiErrorMessage,
} from './discovery.ts';
import { webhookRateLimiter } from './rate-limit.ts';

export const MAX_EMAILS_PER_WEBHOOK_BATCH = 50;

export interface EmailWebhookRouterDeps {
  ensureInit?: typeof ensureInitialized;
  ingestBatch?: typeof ingestEmailBatchWithBudget;
  ingestSingle?: typeof ingestEmailCandidatesWithBudget;
  recordAudit?: typeof recordAuditLog;
  checkCooldown?: typeof getActiveGeminiCooldown;
  persistCooldown?: typeof recordGeminiQuotaCooldown;
  acquireLease?: typeof acquireDbGeminiLease;
  isGeminiReady?: () => boolean;
  webhookLimiter?: express.RequestHandler;
}

function asyncWebhookHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void> | void,
) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch((err) => {
      console.error('Job Assistant email webhook error:', err);
      if (res.headersSent) return;
      const msg = sanitizeAiErrorMessage(err instanceof Error ? err.message : 'Internal server error.');
      res.status(500).json({ error: msg || 'Internal server error.' });
    });
  };
}

export function createEmailAlertWebhookRouter(deps: EmailWebhookRouterDeps = {}) {
  const router = express.Router();
  const ensureInitFn = deps.ensureInit ?? ensureInitialized;
  const ingestBatchFn = deps.ingestBatch ?? ingestEmailBatchWithBudget;
  const ingestSingleFn = deps.ingestSingle ?? ingestEmailCandidatesWithBudget;
  const recordAuditFn = deps.recordAudit ?? recordAuditLog;
  const checkCooldownFn = deps.checkCooldown ?? getActiveGeminiCooldown;
  const persistCooldownFn = deps.persistCooldown ?? recordGeminiQuotaCooldown;
  const acquireLeaseFn = deps.acquireLease ?? acquireDbGeminiLease;
  const isGeminiReadyFn = deps.isGeminiReady ?? isGeminiConfigured;
  const effectiveWebhookLimiter = deps.webhookLimiter ?? webhookRateLimiter;

  function authenticateWebhookRequest(req: Request, res: Response): boolean {
    const secret = process.env['JOB_ALERT_WEBHOOK_SECRET'];
    if (!secret || !secret.trim()) {
      res.status(503).json({ error: 'JOB_ALERT_WEBHOOK_SECRET is not configured on the server.' });
      return false;
    }
    const headerSecret =
      typeof req.headers['x-webhook-secret'] === 'string' ? req.headers['x-webhook-secret'] : undefined;
    const authBearer =
      typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')
        ? req.headers.authorization.slice(7).trim()
        : undefined;
    const provided = headerSecret || authBearer;
    if (!constantTimeHeaderMatch(provided, secret)) {
      res.status(401).json({ error: 'Unauthorized webhook request.' });
      return false;
    }
    return true;
  }

  async function handleWebhookBatchPayload(req: Request, res: Response): Promise<void> {
    if (!Array.isArray(req.body?.emails)) {
      res.status(400).json({ error: 'Request body must contain an "emails" array.' });
      return;
    }
    const rawEmails = req.body.emails as unknown[];
    if (rawEmails.length > MAX_EMAILS_PER_WEBHOOK_BATCH) {
      res.status(400).json({
        error: `Batch exceeds maximum of ${MAX_EMAILS_PER_WEBHOOK_BATCH} emails per webhook request.`,
      });
      return;
    }

    const emails = rawEmails.map((entry) => {
      const item = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
      return {
        messageId: typeof item['messageId'] === 'string' ? item['messageId'] : undefined,
        threadId: typeof item['threadId'] === 'string' ? item['threadId'] : undefined,
        from: typeof item['from'] === 'string' ? item['from'] : undefined,
        subject: typeof item['subject'] === 'string' ? item['subject'] : undefined,
        html: typeof item['html'] === 'string' ? item['html'] : undefined,
        text: typeof item['text'] === 'string' ? item['text'] : undefined,
        rawEmail: typeof item['rawEmail'] === 'string' ? item['rawEmail'] : undefined,
        plain: typeof item['plain'] === 'string' ? item['plain'] : undefined,
        platform: typeof item['platform'] === 'string' ? item['platform'] : undefined,
      };
    });

    const batchResult = await ingestBatchFn(emails, {
      actor: 'webhook',
      runAiMatch: isGeminiReadyFn(),
      notifyWhatsApp: true,
      isGeminiReady: isGeminiReadyFn,
      checkCooldown: checkCooldownFn,
      persistCooldown: persistCooldownFn,
      acquireLease: acquireLeaseFn,
    });

    await recordAuditFn({
      eventType: 'email_alert_ingest',
      actor: 'webhook',
      summary: `Webhook batch ingested ${batchResult.emailsProcessed} emails (${batchResult.emailsSucceeded} ok, ${batchResult.emailsFailed} failed): parsed ${batchResult.parsed}, inserted ${batchResult.inserted}, duplicates ${batchResult.duplicates}, non-India skipped ${batchResult.locationExcluded}, expired ${batchResult.expired}, Gemini calls ${batchResult.geminiCallsUsed}.`,
      details: {
        mode: 'batch',
        emailsProcessed: batchResult.emailsProcessed,
        emailsSucceeded: batchResult.emailsSucceeded,
        emailsFailed: batchResult.emailsFailed,
        parseErrorsCount: batchResult.parseErrors.length,
        locationExcluded: batchResult.locationExcluded,
        aiAttemptsUsed: batchResult.aiAttemptsUsed,
        geminiCallsUsed: batchResult.geminiCallsUsed,
        aiQuotaExhausted: batchResult.aiQuotaExhausted,
        cooldownActive: batchResult.cooldownActive,
        cooldownPersisted: batchResult.cooldownPersisted,
        cooldownUntil: batchResult.cooldownUntil || null,
      },
    });

    res.json(batchResult);
  }

  router.post(
    '/ingest/email-alert-webhook/batch',
    effectiveWebhookLimiter,
    asyncWebhookHandler(async (req: Request, res: Response) => {
      if (!authenticateWebhookRequest(req, res)) return;
      await ensureInitFn();
      await handleWebhookBatchPayload(req, res);
    }),
  );

  router.post(
    '/ingest/email-alert-webhook',
    effectiveWebhookLimiter,
    asyncWebhookHandler(async (req: Request, res: Response) => {
      if (!authenticateWebhookRequest(req, res)) return;
      await ensureInitFn();

      if (Array.isArray(req.body?.emails)) {
        await handleWebhookBatchPayload(req, res);
        return;
      }

      const rawEmail = String(
        req.body?.rawEmail || req.body?.html || req.body?.text || req.body?.plain || '',
      );
      const platformHint = typeof req.body?.platform === 'string' ? req.body.platform : undefined;
      const subject = typeof req.body?.subject === 'string' ? req.body.subject : undefined;
      const from = typeof req.body?.from === 'string' ? req.body.from : undefined;

      const parsedResult = parseEmailAlertContent(rawEmail, platformHint, { subject, from });
      const batchResult = await ingestSingleFn(parsedResult.candidates, {
        actor: 'webhook',
        runAiMatch: isGeminiReadyFn(),
        notifyWhatsApp: true,
        isGeminiReady: isGeminiReadyFn,
        checkCooldown: checkCooldownFn,
        persistCooldown: persistCooldownFn,
        acquireLease: acquireLeaseFn,
      });
      const parseErrors = [...parsedResult.parseErrors, ...batchResult.parseErrors];

      await recordAuditFn({
        eventType: 'email_alert_ingest',
        actor: 'webhook',
        summary: `Webhook ingested ${parsedResult.detectedPlatform}: parsed ${parsedResult.candidates.length}, inserted ${batchResult.inserted}, duplicates ${batchResult.duplicates}, non-India skipped ${batchResult.locationExcluded}, expired ${batchResult.expired}, Gemini calls ${batchResult.geminiCallsUsed}.`,
        details: {
          mode: 'single',
          detectedPlatform: parsedResult.detectedPlatform,
          parseErrorsCount: parseErrors.length,
          locationExcluded: batchResult.locationExcluded,
          aiAttemptsUsed: batchResult.aiAttemptsUsed,
          geminiCallsUsed: batchResult.geminiCallsUsed,
          aiQuotaExhausted: batchResult.aiQuotaExhausted,
          cooldownActive: batchResult.cooldownActive,
          cooldownPersisted: batchResult.cooldownPersisted,
          cooldownUntil: batchResult.cooldownUntil || null,
        },
      });

      res.json({
        ok: true,
        detectedPlatform: parsedResult.detectedPlatform,
        parsed: parsedResult.candidates.length,
        parseErrors,
        inserted: batchResult.inserted,
        duplicates: batchResult.duplicates,
        expired: batchResult.expired,
        locationExcluded: batchResult.locationExcluded,
        matchingResults: batchResult.matchingResults,
        aiAttemptsUsed: batchResult.aiAttemptsUsed,
        geminiCallsUsed: batchResult.geminiCallsUsed,
        aiQuotaExhausted: batchResult.aiQuotaExhausted,
        cooldownActive: batchResult.cooldownActive,
        cooldownPersisted: batchResult.cooldownPersisted,
        cooldownUntil: batchResult.cooldownUntil,
        aiNotice: sanitizeAiErrorMessage(batchResult.aiNotice),
      });
    }),
  );

  return router;
}
