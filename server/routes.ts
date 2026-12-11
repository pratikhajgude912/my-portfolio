import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { and, asc, desc, eq, gte, ilike, or, sql } from 'drizzle-orm';
import {
  AI_MODEL_NAME,
  analyzeJobWithGemini,
  buildVerifiedApplicationFields,
  detectBaselineMissingInfo,
  isGeminiConfigured,
  prepareApplicationWithGemini,
} from './ai.ts';
import type { MissingInfoItem, PreparedFormField } from './ai.ts';
import { constantTimeHeaderMatch, verifyCloudSchedulerOidcToken } from './auth.ts';
import { cronRateLimiter, ownerRateLimiter } from './rate-limit.ts';
import {
  applications,
  auditLogs,
  db,
  DEFAULT_HIGH_MATCH_THRESHOLD,
  DEFAULT_SCHEDULER_INTERVAL_MINUTES,
  discoverySources,
  ensureInitialized,
  getProfile,
  integrationSettings,
  jobs,
  notificationLogs,
  profile as profileTable,
  recordAuditLog,
  safeJsonArray,
  safeJsonValue,
  schedulerLogs,
  SOURCE_CATEGORIES,
  VALID_STATUSES,
} from './db.ts';
import type { JobStatus } from './db.ts';
import {
  autoPrepareApplicationDraftForJob,
  evaluateIndiaJobLocation,
  inspectManualJobUrl,
  parseEmailAlertContent,
  storeCandidateAndMatch,
} from './discovery.ts';
import { runDiscoveryAndMatchingCycle, updateSchedulerNextRunMetadata } from './scheduler.ts';
import { validateOutboundUrl } from './security.ts';
import { getWhatsAppEnvStatus, normalizeWhatsAppNumber, sendWhatsAppNotification } from './whatsapp.ts';
import { isValidWhatsAppRecipient } from './phone.ts';
import { requireOwnerFirebaseAuth, type AuthRequest } from '../src/middleware/auth.ts';

function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void> | void,
) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch((err) => {
      console.error('Job Assistant route error:', err);
      if (res.headersSent) return;
      const msg = err instanceof Error ? err.message : 'Internal server error.';
      res.status(500).json({ error: msg });
    });
  };
}

function isRowIndiaEligible(row: typeof jobs.$inferSelect): boolean {
  if (row.regionBucket !== 'India') return false;
  return evaluateIndiaJobLocation({
    location: row.location || '',
    workMode: row.workMode || '',
    descriptionText: row.descriptionText || '',
    title: row.title || '',
  }).eligible;
}

function serializeJob(row: typeof jobs.$inferSelect) {
  return {
    id: row.id,
    source_id: row.sourceId ?? null,
    source_name: row.sourceName,
    source_category: row.sourceCategory || 'Manual Entries',
    source_priority: Number(row.sourcePriority ?? 5),
    company_name: row.companyName,
    title: row.title,
    job_url: row.jobUrl,
    location: row.location || '',
    work_mode: row.workMode || '',
    salary_info: row.salaryInfo || '',
    experience_required: row.experienceRequired || '',
    region_bucket: row.regionBucket || 'Unclassified',
    posted_at: row.postedAt || '',
    expires_at: row.expiresAt || '',
    is_expired: Number(row.isExpired) === 1,
    description_text: row.descriptionText || '',
    responsibilities: safeJsonArray(row.responsibilitiesJson || '[]'),
    match_score: row.matchScore === null || row.matchScore === undefined ? null : Number(row.matchScore),
    is_relevant: row.isRelevant === null || row.isRelevant === undefined ? null : Number(row.isRelevant) === 1,
    matching_skills: safeJsonArray(row.matchingSkillsJson || '[]'),
    missing_skills: safeJsonArray(row.missingSkillsJson || '[]'),
    experience_suitability: row.experienceSuitability || '',
    recommended_resume: row.recommendedResume || '',
    ai_rationale: row.aiRationale || '',
    ai_model: row.aiModel || '',
    status: row.status,
    is_saved: Number(row.isSaved) === 1,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

function serializeApplication(row: typeof applications.$inferSelect) {
  return {
    id: row.id,
    job_id: row.jobId,
    company_name: row.companyName,
    job_title: row.jobTitle,
    job_url: row.jobUrl,
    job_source: row.jobSource,
    match_score: row.matchScore === null || row.matchScore === undefined ? null : Number(row.matchScore),
    resume_version: row.resumeVersion || '',
    recommended_rationale: row.recommendedRationale || '',
    cover_letter: row.coverLetter || '',
    screening_qa: safeJsonValue<Array<{ question: string; answer: string }>>(row.screeningQaJson || '[]', []),
    prepared_fields: safeJsonValue<PreparedFormField[]>(row.preparedFieldsJson || '[]', []),
    missing_info: safeJsonValue<MissingInfoItem[]>(row.missingInfoJson || '[]', []),
    application_date: row.applicationDate || '',
    approved_at: row.approvedAt || '',
    rejected_at: row.rejectedAt || '',
    submitted_confirmed_at: row.submittedConfirmedAt || '',
    status: row.status,
    notes: row.notes || '',
    created_at: row.createdAt || '',
    updated_at: row.updatedAt,
  };
}

function serializeNotificationLog(row: typeof notificationLogs.$inferSelect) {
  return {
    id: row.id,
    job_id: row.jobId ?? null,
    event_type: row.eventType,
    recipient_phone: row.recipientPhone,
    template_name: row.templateName,
    message_preview: row.messagePreview,
    status: row.status,
    provider_message_id: row.providerMessageId,
    error_detail: row.errorDetail,
    created_at: row.createdAt,
  };
}

function serializeSchedulerLog(row: typeof schedulerLogs.$inferSelect) {
  return {
    id: row.id,
    run_type: row.runType,
    sources_checked: row.sourcesChecked,
    jobs_found: row.jobsFound,
    duplicates_skipped: row.duplicatesSkipped,
    matches_created: row.matchesCreated,
    notifications_sent: row.notificationsSent,
    status: row.status,
    summary: row.summary,
    error_detail: row.errorDetail,
    next_run_at: row.nextRunAt,
    created_at: row.createdAt,
  };
}

function serializeAuditLog(row: typeof auditLogs.$inferSelect) {
  return {
    id: row.id,
    event_type: row.eventType,
    job_id: row.jobId ?? null,
    application_id: row.applicationId ?? null,
    actor: row.actor,
    summary: row.summary,
    details: safeJsonValue<Record<string, unknown>>(row.detailsJson || '{}', {}),
    created_at: row.createdAt,
  };
}

export function createJobAssistantRouter() {
  const router = express.Router();

  router.use((_req, res, next) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // ---- External Secret-Authenticated Ingestion / Cloud Scheduler Webhooks (Fail-Closed) ----
  router.post(
    '/ingest/email-alert-webhook',
    asyncHandler(async (req: Request, res: Response) => {
      const secret = process.env['JOB_ALERT_WEBHOOK_SECRET'];
      if (!secret || !secret.trim()) {
        res.status(503).json({ error: 'JOB_ALERT_WEBHOOK_SECRET is not configured on the server.' });
        return;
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
        return;
      }

      await ensureInitialized();

      const rawEmail = String(
        req.body?.rawEmail || req.body?.html || req.body?.text || req.body?.plain || '',
      );
      const platformHint = typeof req.body?.platform === 'string' ? req.body.platform : undefined;
      const subject = typeof req.body?.subject === 'string' ? req.body.subject : undefined;
      const from = typeof req.body?.from === 'string' ? req.body.from : undefined;

      const parsedResult = parseEmailAlertContent(rawEmail, platformHint, { subject, from });
      const parseErrors = [...parsedResult.parseErrors];

      let inserted = 0;
      let duplicates = 0;
      let expired = 0;
      let locationExcluded = 0;
      const matchingResults: Array<Record<string, unknown>> = [];

      for (const c of parsedResult.candidates) {
        try {
          await validateOutboundUrl(c.jobUrl);
        } catch (err) {
          parseErrors.push(`Skipped invalid URL "${c.jobUrl}": ${err instanceof Error ? err.message : 'blocked'}`);
          continue;
        }
        const outcome = await storeCandidateAndMatch(c, {
          runAiMatch: isGeminiConfigured(),
          actor: 'webhook',
          notifyWhatsApp: true,
        });
        if (outcome.outcome === 'inserted') {
          inserted += 1;
          matchingResults.push({
            id: outcome.jobId,
            title: outcome.title,
            company_name: outcome.companyName,
            source_name: outcome.sourceName,
            source_category: outcome.sourceCategory,
            region_bucket: outcome.regionBucket,
            match_score: outcome.matchScore ?? null,
            is_relevant: outcome.isRelevant ?? null,
            status: outcome.status,
            autoPrepared: Boolean(outcome.autoPrepared),
            whatsappStatus: outcome.whatsappStatus || null,
            aiError: outcome.aiError || null,
          });
        } else if (outcome.outcome === 'duplicate') {
          duplicates += 1;
        } else if (outcome.outcome === 'expired') {
          expired += 1;
        } else if (outcome.outcome === 'location_excluded') {
          locationExcluded += 1;
        }
      }

      await recordAuditLog({
        eventType: 'email_alert_ingest',
        actor: 'webhook',
        summary: `Webhook ingested ${parsedResult.detectedPlatform}: parsed ${parsedResult.candidates.length}, inserted ${inserted}, duplicates ${duplicates}, non-India skipped ${locationExcluded}, expired ${expired}.`,
        details: { detectedPlatform: parsedResult.detectedPlatform, parseErrorsCount: parseErrors.length, locationExcluded },
      });

      res.json({
        ok: true,
        detectedPlatform: parsedResult.detectedPlatform,
        parsed: parsedResult.candidates.length,
        parseErrors,
        inserted,
        duplicates,
        expired,
        locationExcluded,
        matchingResults,
      });
    }),
  );

  router.post(
  '/scheduler/cron',
  cronRateLimiter,
  asyncHandler(async (req: Request, res: Response) => {
      const cronSecret = process.env['SCHEDULER_CRON_SECRET']?.trim() || '';
      const oidcEmail = process.env['SCHEDULER_OIDC_EMAIL']?.trim() || '';
      const oidcAudience = process.env['SCHEDULER_OIDC_AUDIENCE']?.trim() || '';

      if (!cronSecret && !oidcEmail) {
        res.status(503).json({
          error: 'Scheduler authentication is not configured. Set SCHEDULER_OIDC_EMAIL or SCHEDULER_CRON_SECRET on the server.',
        });
        return;
      }

      let authorized = false;

      // 1. Google Cloud Scheduler Service Account OIDC JWT verification
      const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
      if (oidcEmail && authHeader.startsWith('Bearer ')) {
        const bearer = authHeader.slice(7).trim();
        const oidcResult = await verifyCloudSchedulerOidcToken(bearer, oidcEmail, oidcAudience || undefined);
        if (oidcResult.valid) {
          authorized = true;
        } else {
          console.warn('Cloud Scheduler OIDC verification rejected:', oidcResult.reason);
        }
      }

      // 2. Fallback / alternative strong server-side secret header
      if (!authorized && cronSecret) {
        const provided = typeof req.headers['x-cron-secret'] === 'string' ? req.headers['x-cron-secret'] : undefined;
        if (constantTimeHeaderMatch(provided, cronSecret)) {
          authorized = true;
        }
      }

      if (!authorized) {
        res.status(401).json({ error: 'Unauthorized cron trigger.' });
        return;
      }

      const result = await runDiscoveryAndMatchingCycle('cron');
      res.json(result);
    }),
  );

  // ---- All Routes Below Require Verified Owner Firebase ID Token ----
  router.use(ownerRateLimiter);
  router.use(requireOwnerFirebaseAuth);
  router.use(
    asyncHandler(async (_req: Request, _res: Response, next: NextFunction) => {
      await ensureInitialized();
      next();
    }),
  );

  router.get('/auth/session', (req: AuthRequest, res: Response) => {
    res.json({
      authenticated: true,
      email: req.user?.email || '',
      uid: req.user?.uid || '',
    });
  });

  // ---- Overview ----
  router.get(
    '/overview',
    asyncHandler(async (_req: Request, res: Response) => {
      const [indiaCandidateRows, recentNotifRows, recentRunRows, recentAuditRows, settingsRows] =
        await Promise.all([
          db.select().from(jobs).where(eq(jobs.regionBucket, 'India')).orderBy(desc(jobs.updatedAt)),
          db.select().from(notificationLogs).orderBy(desc(notificationLogs.id)).limit(8),
          db.select().from(schedulerLogs).orderBy(desc(schedulerLogs.id)).limit(5),
          db.select().from(auditLogs).orderBy(desc(auditLogs.id)).limit(20),
          db.select().from(integrationSettings).where(eq(integrationSettings.id, 1)).limit(1),
        ]);

      const eligibleJobs = indiaCandidateRows.filter(isRowIndiaEligible);
      const matchedCount = eligibleJobs.filter((r) => r.matchScore !== null && r.matchScore !== undefined).length;
      const settings = settingsRows[0];

      res.json({
        stats: {
          totalJobs: eligibleJobs.length,
          matchedJobs: matchedCount,
          unscoredCount: eligibleJobs.length - matchedCount,
          indiaJobs: matchedCount,
          intlRemoteJobs: 0,
          pendingApprovals: eligibleJobs.filter((r) => r.status === 'Awaiting Approval').length,
          approvedReady: eligibleJobs.filter((r) => r.status === 'Approved').length,
          submittedCount: eligibleJobs.filter((r) => r.status === 'Submitted').length,
          interviewCount: eligibleJobs.filter((r) => r.status === 'Interview').length,
          savedCount: eligibleJobs.filter((r) => Number(r.isSaved) === 1).length,
        },
        integrations: {
          geminiConfigured: isGeminiConfigured(),
          geminiModel: AI_MODEL_NAME,
          whatsapp: getWhatsAppEnvStatus(),
          whatsappOptIn: Number(settings?.whatsappOptIn ?? 0) === 1,
          emailAlertWebhookConfigured: Boolean(process.env['JOB_ALERT_WEBHOOK_SECRET']?.trim()),
          cronSecretConfigured: Boolean(process.env['SCHEDULER_CRON_SECRET']?.trim()),
          oidcSchedulerConfigured: Boolean(process.env['SCHEDULER_OIDC_EMAIL']?.trim()),
          scheduleEnabled: Number(settings?.scheduleEnabled ?? 1) === 1,
          scheduleIntervalMinutes: Number(settings?.scheduleIntervalMinutes ?? DEFAULT_SCHEDULER_INTERVAL_MINUTES),
          lastScheduledRunAt: settings?.lastScheduledRunAt || '',
          nextScheduledRunAt: settings?.nextScheduledRunAt || '',
          highMatchThreshold: Number(settings?.minMatchScoreNotify ?? DEFAULT_HIGH_MATCH_THRESHOLD),
        },
        recentJobs: eligibleJobs.slice(0, 6).map(serializeJob),
        recentNotifications: recentNotifRows.map(serializeNotificationLog),
        recentRuns: recentRunRows.map(serializeSchedulerLog),
        recentAuditLogs: recentAuditRows.map(serializeAuditLog),
      });
    }),
  );

  router.get(
    '/audit-logs',
    asyncHandler(async (_req: Request, res: Response) => {
      const logs = await db.select().from(auditLogs).orderBy(desc(auditLogs.id)).limit(100);
      res.json({ auditLogs: logs.map(serializeAuditLog) });
    }),
  );

  // ---- Profile ----
  router.get(
    '/profile',
    asyncHandler(async (_req: Request, res: Response) => {
      res.json(await getProfile());
    }),
  );

  router.put(
    '/profile',
    asyncHandler(async (req: Request, res: Response) => {
      const b = req.body || {};
      const current = await getProfile();
      const toStringArray = (val: unknown, fallback: string[]) =>
        Array.isArray(val) ? val.map((x) => String(x).trim()).filter(Boolean).slice(0, 40) : fallback;

      const resumeVersions = Array.isArray(b.resume_versions)
        ? b.resume_versions
            .map((r: Record<string, unknown>, idx: number) => ({
              id: String(r['id'] || `resume-${idx + 1}`).slice(0, 60),
              name: String(r['name'] || '').trim().slice(0, 140),
              focus: String(r['focus'] || '').trim().slice(0, 300),
              fileRef: String(r['fileRef'] || '').trim().slice(0, 200),
            }))
            .filter((r: { name: string }) => r.name.length > 0)
        : current.resume_versions;

      const yearsExp = Number(b.years_experience);
      const cleanYears = Number.isFinite(yearsExp) && yearsExp >= 0 && yearsExp <= 60 ? yearsExp : current.years_experience;

      await db
        .update(profileTable)
        .set({
          fullName: String(b.full_name ?? current.full_name).trim().slice(0, 120),
          headline: String(b.headline ?? current.headline).trim().slice(0, 220),
          email: String(b.email ?? current.email).trim().slice(0, 160),
          phone: String(b.phone ?? current.phone).trim().slice(0, 60),
          location: String(b.location ?? current.location).trim().slice(0, 160),
          portfolioUrl: String(b.portfolio_url ?? current.portfolio_url).trim().slice(0, 300),
          linkedinUrl: String(b.linkedin_url ?? current.linkedin_url).trim().slice(0, 300),
          behanceUrl: String(b.behance_url ?? current.behance_url).trim().slice(0, 300),
          yearsExperience: cleanYears,
          targetRolesJson: JSON.stringify(toStringArray(b.target_roles, current.target_roles)),
          skillsJson: JSON.stringify(toStringArray(b.skills, current.skills)),
          toolsJson: JSON.stringify(toStringArray(b.tools, current.tools)),
          preferredLocationsJson: JSON.stringify(toStringArray(b.preferred_locations, current.preferred_locations)),
          workModesJson: JSON.stringify(toStringArray(b.work_modes, current.work_modes)),
          salaryExpectation: String(b.salary_expectation ?? current.salary_expectation).trim().slice(0, 200),
          resumeVersionsJson: JSON.stringify(resumeVersions),
          experienceSummary: String(b.experience_summary ?? current.experience_summary).trim().slice(0, 8000),
          educationSummary: String(b.education_summary ?? current.education_summary).trim().slice(0, 4000),
          updatedAt: new Date().toISOString(),
        })
        .where(eq(profileTable.id, 1));

      res.json(await getProfile());
    }),
  );

  // ---- Jobs ----
  router.get(
    '/jobs',
    asyncHandler(async (req: Request, res: Response) => {
      const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
      const sourceCategory = typeof req.query.sourceCategory === 'string' ? req.query.sourceCategory.trim() : '';
      const regionBucket = typeof req.query.regionBucket === 'string' ? req.query.regionBucket.trim() : '';
      const saved = req.query.saved === '1' || req.query.saved === 'true';
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      const minScore = req.query.minScore ? Number(req.query.minScore) : null;

      if (regionBucket && regionBucket !== 'India') {
        res.json({ jobs: [] });
        return;
      }

      const conditions = [eq(jobs.regionBucket, 'India')];
      if (status && (VALID_STATUSES as readonly string[]).includes(status)) {
        conditions.push(eq(jobs.status, status));
      }
      if (sourceCategory && (SOURCE_CATEGORIES as readonly string[]).includes(sourceCategory)) {
        conditions.push(eq(jobs.sourceCategory, sourceCategory));
      }
      if (saved) {
        conditions.push(eq(jobs.isSaved, 1));
      }
      if (minScore !== null && Number.isFinite(minScore)) {
        conditions.push(gte(sql`COALESCE(${jobs.matchScore}, -1)`, minScore));
      }
      if (q) {
        const pattern = `%${q}%`;
        conditions.push(
          or(
            ilike(jobs.title, pattern),
            ilike(jobs.companyName, pattern),
            ilike(jobs.location, pattern),
            ilike(jobs.sourceName, pattern),
            ilike(jobs.sourceCategory, pattern),
          )!,
        );
      }

      const rows = await db
        .select()
        .from(jobs)
        .where(and(...conditions))
        .orderBy(
          sql`CASE WHEN ${jobs.matchScore} IS NULL THEN 1 ELSE 0 END ASC`,
          sql`COALESCE(${jobs.isRelevant}, 0) DESC`,
          sql`COALESCE(${jobs.matchScore}, -1) DESC`,
          asc(jobs.sourcePriority),
          desc(jobs.updatedAt),
        )
        .limit(250);

      res.json({ jobs: rows.filter(isRowIndiaEligible).map(serializeJob) });
    }),
  );

  router.post(
    '/jobs/inspect-url',
    asyncHandler(async (req: Request, res: Response) => {
      try {
        const url = String(req.body?.url || '');
        const result = await inspectManualJobUrl(url);
        res.json(result);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid job URL.' });
      }
    }),
  );

  router.post(
    '/jobs/manual',
    asyncHandler(async (req: Request, res: Response) => {
      try {
        const b = req.body || {};
        const jobUrl = String(b.jobUrl || '').trim();
        await validateOutboundUrl(jobUrl);
        const title = String(b.title || '').trim();
        const companyName = String(b.companyName || '').trim();
        const descriptionText = String(b.descriptionText || '').trim();
        if (!title || !companyName) {
          res.status(400).json({ error: 'Job title and company name are required.' });
          return;
        }

        const runAi = b.runAiMatch !== false;
        const result = await storeCandidateAndMatch(
          {
            externalId: jobUrl,
            companyName,
            title,
            jobUrl,
            location: String(b.location || ''),
            workMode: String(b.workMode || ''),
            salaryInfo: String(b.salaryInfo || ''),
            experienceRequired: String(b.experienceRequired || ''),
            postedAt: new Date().toISOString(),
            expiresAt: String(b.expiresAt || ''),
            descriptionText: descriptionText || `${title} at ${companyName}`,
            sourceName: String(b.sourceName || 'Manual Job URL'),
            sourceCategory: 'Manual Entries',
            sourcePriority: 5,
            sourceId: null,
          },
          { runAiMatch: runAi, actor: 'owner', notifyWhatsApp: true },
        );

        if (result.outcome === 'location_excluded') {
          res.status(400).json({
            error:
              result.locationReason ||
              'Only jobs based in India or remote roles explicitly open to India residents are accepted.',
          });
          return;
        }
        if (result.outcome === 'duplicate') {
          res.status(409).json({
            error: 'This job already exists in your tracker (duplicate prevented).',
            jobId: result.jobId,
          });
          return;
        }
        if (result.outcome === 'expired') {
          res.status(400).json({ error: 'This job posting is marked as expired or closed.' });
          return;
        }

        const rows = await db.select().from(jobs).where(eq(jobs.id, result.jobId!)).limit(1);
        res.status(201).json({
          job: serializeJob(rows[0]),
          aiError: result.aiError,
          autoPrepared: Boolean(result.autoPrepared),
          whatsappStatus: result.whatsappStatus,
        });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to add job.' });
      }
    }),
  );

  router.post(
    '/jobs/:id/analyze',
    asyncHandler(async (req: Request, res: Response) => {
      const jobId = Number(req.params['id']);
      const jobRows = await db.select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
      const row = jobRows[0];
      if (!row) {
        res.status(404).json({ error: 'Job not found.' });
        return;
      }
      if (!isGeminiConfigured()) {
        res.status(503).json({
          error: 'JOB_ASSISTANT_GEMINI_KEY is not configured in Settings > Secrets. Add your Gemini API key on the server to run AI matching.',
        });
        return;
      }

      try {
        const profile = await getProfile();
        const settingsRows = await db.select().from(integrationSettings).where(eq(integrationSettings.id, 1)).limit(1);
        const highMatchThreshold = Number(settingsRows[0]?.minMatchScoreNotify ?? DEFAULT_HIGH_MATCH_THRESHOLD);

        const analysis = await analyzeJobWithGemini(
          {
            title: row.title,
            companyName: row.companyName,
            location: row.location || '',
            workMode: row.workMode || '',
            salaryInfo: row.salaryInfo || '',
            experienceRequired: row.experienceRequired || '',
            sourceName: row.sourceName,
            descriptionText: row.descriptionText || '',
          },
          profile,
        );

        const currentStatus = row.status;
        const isHighMatch = analysis.isRelevant && analysis.matchScore >= highMatchThreshold;
        const nextStatus =
          currentStatus === 'New' || currentStatus === 'Matched'
            ? isHighMatch
              ? 'Awaiting Approval'
              : 'Matched'
            : currentStatus;

        const locationCheck = evaluateIndiaJobLocation({
          location: analysis.location || row.location || '',
          workMode: analysis.workMode || row.workMode || '',
          descriptionText: row.descriptionText || '',
          title: row.title || '',
        });
        const effectiveRegionBucket =
          row.regionBucket === 'India' && locationCheck.eligible ? 'India' : analysis.regionBucket;

        await db
          .update(jobs)
          .set({
            matchScore: analysis.matchScore,
            isRelevant: analysis.isRelevant ? 1 : 0,
            regionBucket: effectiveRegionBucket,
            experienceRequired: analysis.experienceRequired,
            matchingSkillsJson: JSON.stringify(analysis.matchingSkills),
            missingSkillsJson: JSON.stringify(analysis.missingOrPreferredSkills),
            experienceSuitability: analysis.experienceSuitability,
            responsibilitiesJson: JSON.stringify(analysis.responsibilities),
            location: analysis.location,
            workMode: analysis.workMode,
            salaryInfo: analysis.salaryInfo,
            recommendedResume: analysis.recommendedResume,
            aiRationale: analysis.rationale,
            aiModel: AI_MODEL_NAME,
            status: nextStatus,
            updatedAt: new Date().toISOString(),
          })
          .where(eq(jobs.id, jobId));

        await recordAuditLog({
          eventType: 'ai_match',
          jobId,
          actor: 'owner',
          summary: `AI re-scored "${row.title}" at ${row.companyName}: ${analysis.matchScore}% (${analysis.regionBucket}).`,
          details: { nextStatus, highMatchThreshold },
        });

        let prepResult: { applicationId: number; prepError?: string; whatsappStatus?: string } | null = null;
        if (isHighMatch && nextStatus === 'Awaiting Approval') {
          prepResult = await autoPrepareApplicationDraftForJob(jobId, {
            notifyWhatsApp: true,
            actor: 'owner',
          });
        }

        const [updatedJob] = await db.select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
        const updatedAppRows = prepResult
          ? await db.select().from(applications).where(eq(applications.id, prepResult.applicationId)).limit(1)
          : [];
        res.json({
          job: serializeJob(updatedJob),
          application: updatedAppRows[0] ? serializeApplication(updatedAppRows[0]) : undefined,
          autoPrepared: Boolean(prepResult),
          prepError: prepResult?.prepError,
          whatsappStatus: prepResult?.whatsappStatus,
        });
      } catch (err) {
        res.status(502).json({ error: err instanceof Error ? err.message : 'Gemini AI matching request failed.' });
      }
    }),
  );

  router.post(
    '/jobs/:id/save',
    asyncHandler(async (req: Request, res: Response) => {
      const jobId = Number(req.params['id']);
      const rows = await db.select({ id: jobs.id, isSaved: jobs.isSaved }).from(jobs).where(eq(jobs.id, jobId)).limit(1);
      const row = rows[0];
      if (!row) {
        res.status(404).json({ error: 'Job not found.' });
        return;
      }
      const nextSaved = typeof req.body?.saved === 'boolean' ? (req.body.saved ? 1 : 0) : row.isSaved === 1 ? 0 : 1;
      await db.update(jobs).set({ isSaved: nextSaved, updatedAt: new Date().toISOString() }).where(eq(jobs.id, jobId));
      const [updated] = await db.select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
      res.json({ job: serializeJob(updated) });
    }),
  );

  router.patch(
    '/jobs/:id/status',
    asyncHandler(async (req: Request, res: Response) => {
      const jobId = Number(req.params['id']);
      const nextStatus = String(req.body?.status || '') as JobStatus;
      if (!(VALID_STATUSES as readonly string[]).includes(nextStatus)) {
        res.status(400).json({ error: 'Invalid status value.' });
        return;
      }
      if (nextStatus === 'Submitted') {
        res.status(400).json({
          error: 'Approval-only safeguard: confirm submission from the Applications tracker after applying on the official site.',
        });
        return;
      }
      const rows = await db.select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
      const row = rows[0];
      if (!row) {
        res.status(404).json({ error: 'Job not found.' });
        return;
      }
      const now = new Date().toISOString();
      await db.transaction(async (tx) => {
        await tx.update(jobs).set({ status: nextStatus, updatedAt: now }).where(eq(jobs.id, jobId));
        await tx.update(applications).set({ status: nextStatus, updatedAt: now }).where(eq(applications.jobId, jobId));
      });

      const settingsRows = await db.select().from(integrationSettings).where(eq(integrationSettings.id, 1)).limit(1);
      const settings = settingsRows[0];
      if (nextStatus === 'Awaiting Approval') {
        const existingApp = await db.select({ id: applications.id }).from(applications).where(eq(applications.jobId, jobId)).limit(1);
        if (existingApp.length === 0) {
          await autoPrepareApplicationDraftForJob(jobId, { notifyWhatsApp: false, actor: 'owner' });
        } else {
          await sendWhatsAppNotification({
            jobId,
            eventType: 'awaiting_approval',
            templateName: settings?.whatsappTemplateApproval || 'prarts_job_approval_needed',
            bodyParams: [row.companyName, row.title],
            messagePreview: `PRARTS AI Job Assistant: ${row.title} at ${row.companyName} is awaiting your approval in your private dashboard.`,
          });
        }
      } else if (nextStatus === 'Interview' || nextStatus === 'Rejected' || nextStatus === 'Withdrawn') {
        await sendWhatsAppNotification({
          jobId,
          eventType: 'status_update',
          templateName: settings?.whatsappTemplateStatus || 'prarts_application_status',
          bodyParams: [row.title, row.companyName, nextStatus],
          messagePreview: `PRARTS AI Job Assistant: Application status updated to ${nextStatus} for ${row.title} at ${row.companyName}.`,
        });
      }

      await recordAuditLog({
        eventType: 'status_updated',
        jobId,
        actor: 'owner',
        summary: `Updated job status for "${row.title}" at ${row.companyName} to ${nextStatus}.`,
      });

      const [updated] = await db.select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
      res.json({ job: serializeJob(updated) });
    }),
  );

  router.delete(
    '/jobs/:id',
    asyncHandler(async (req: Request, res: Response) => {
      const jobId = Number(req.params['id']);
      const deleted = await db.delete(jobs).where(eq(jobs.id, jobId)).returning({ id: jobs.id });
      if (deleted.length === 0) {
        res.status(404).json({ error: 'Job not found.' });
        return;
      }
      res.json({ ok: true });
    }),
  );

  // ---- Approval-Only Application Preparation, Draft Editing & Rejection ----
  router.patch(
    '/approvals/:jobId',
    asyncHandler(async (req: Request, res: Response) => {
      const jobId = Number(req.params['jobId']);
      const jobRows = await db.select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
      const row = jobRows[0];
      if (!row) {
        res.status(404).json({ error: 'Job not found.' });
        return;
      }

      const b = req.body || {};
      const now = new Date().toISOString();
      const profile = await getProfile();
      let appRows = await db.select().from(applications).where(eq(applications.jobId, jobId)).limit(1);
      let existingApp = appRows[0];

      if (!existingApp) {
        const recResume = String(
          b.resume_version || row.recommendedResume || profile.resume_versions[0]?.name || 'ATS Plain-Text Standard Resume',
        );
        const baselineFields = buildVerifiedApplicationFields(profile, recResume);
        const baselineMissing = detectBaselineMissingInfo(profile, {
          title: row.title,
          companyName: row.companyName,
          location: row.location || '',
          workMode: row.workMode || '',
          salaryInfo: row.salaryInfo || '',
          experienceRequired: row.experienceRequired || '',
          sourceName: row.sourceName,
          descriptionText: row.descriptionText || '',
        });
        const [inserted] = await db
          .insert(applications)
          .values({
            jobId,
            companyName: row.companyName,
            jobTitle: row.title,
            jobUrl: row.jobUrl,
            jobSource: row.sourceName,
            matchScore: row.matchScore ?? null,
            resumeVersion: recResume,
            recommendedRationale: row.aiRationale || '',
            coverLetter: '',
            screeningQaJson: '[]',
            preparedFieldsJson: JSON.stringify(baselineFields),
            missingInfoJson: JSON.stringify(baselineMissing),
            status: row.status,
            notes: '',
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        existingApp = inserted;
      }

      const resumeVersion = b.resume_version !== undefined ? String(b.resume_version) : existingApp.resumeVersion;
      const coverLetter = b.cover_letter !== undefined ? String(b.cover_letter) : existingApp.coverLetter;
      const notes = b.notes !== undefined ? String(b.notes) : existingApp.notes;
      const screeningJson = Array.isArray(b.screening_qa)
        ? JSON.stringify(
            b.screening_qa.map((item: Record<string, unknown>) => ({
              question: String(item['question'] || ''),
              answer: String(item['answer'] || ''),
            })),
          )
        : existingApp.screeningQaJson || '[]';
      const preparedFieldsJson = Array.isArray(b.prepared_fields)
        ? JSON.stringify(
            b.prepared_fields.map((f: Record<string, unknown>) => ({
              fieldName: String(f['fieldName'] || ''),
              fieldValue: String(f['fieldValue'] || ''),
              sourceBasis: String(f['sourceBasis'] || 'Owner Confirmed'),
            })),
          )
        : existingApp.preparedFieldsJson || '[]';
      const missingInfoJson = Array.isArray(b.missing_info)
        ? JSON.stringify(
            b.missing_info.map((m: Record<string, unknown>) => ({
              fieldKey: String(m['fieldKey'] || ''),
              question: String(m['question'] || ''),
              reason: String(m['reason'] || ''),
              ownerResponse: String(m['ownerResponse'] || ''),
            })),
          )
        : existingApp.missingInfoJson || '[]';

      const [updatedApp] = await db
        .update(applications)
        .set({
          resumeVersion,
          coverLetter,
          screeningQaJson: screeningJson,
          preparedFieldsJson,
          missingInfoJson,
          notes,
          updatedAt: now,
        })
        .where(eq(applications.id, existingApp.id))
        .returning();

      await recordAuditLog({
        eventType: 'approval_edited',
        jobId,
        applicationId: existingApp.id,
        actor: 'owner',
        summary: `Edited pre-approval package draft for "${row.title}" at ${row.companyName}.`,
      });

      res.json({ application: serializeApplication(updatedApp) });
    }),
  );

  router.post(
    '/jobs/:id/reject',
    asyncHandler(async (req: Request, res: Response) => {
      const jobId = Number(req.params['id']);
      const jobRows = await db.select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
      const row = jobRows[0];
      if (!row) {
        res.status(404).json({ error: 'Job not found.' });
        return;
      }

      const now = new Date().toISOString();
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : '';

      let applicationId = 0;
      await db.transaction(async (tx) => {
        await tx.update(jobs).set({ status: 'Rejected', updatedAt: now }).where(eq(jobs.id, jobId));

        const existingApps = await tx.select().from(applications).where(eq(applications.jobId, jobId)).limit(1);
        const existingApp = existingApps[0];
        if (existingApp) {
          const mergedNotes = reason
            ? [existingApp.notes || '', `Rejected: ${reason}`].filter(Boolean).join('\n')
            : existingApp.notes || '';
          await tx
            .update(applications)
            .set({ status: 'Rejected', rejectedAt: now, notes: mergedNotes, updatedAt: now })
            .where(eq(applications.id, existingApp.id));
          applicationId = existingApp.id;
        } else {
          const [inserted] = await tx
            .insert(applications)
            .values({
              jobId,
              companyName: row.companyName,
              jobTitle: row.title,
              jobUrl: row.jobUrl,
              jobSource: row.sourceName,
              matchScore: row.matchScore ?? null,
              resumeVersion: row.recommendedResume || '',
              rejectedAt: now,
              status: 'Rejected',
              notes: reason ? `Rejected: ${reason}` : '',
              createdAt: now,
              updatedAt: now,
            })
            .returning({ id: applications.id });
          applicationId = inserted.id;
        }
      });

      await recordAuditLog({
        eventType: 'rejected',
        jobId,
        applicationId,
        actor: 'owner',
        summary: `Rejected "${row.title}" at ${row.companyName}${reason ? `: ${reason}` : '.'}`,
      });

      const [updatedJob] = await db.select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
      const [updatedApp] = await db.select().from(applications).where(eq(applications.id, applicationId)).limit(1);
      res.json({ job: serializeJob(updatedJob), application: serializeApplication(updatedApp) });
    }),
  );

  router.post(
    '/jobs/:id/approve',
    asyncHandler(async (req: Request, res: Response) => {
      const jobId = Number(req.params['id']);
      const jobRows = await db.select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
      const row = jobRows[0];
      if (!row) {
        res.status(404).json({ error: 'Job not found.' });
        return;
      }
      const b = req.body || {};
      const customQuestions = Array.isArray(b.questions) ? b.questions.map(String).filter(Boolean) : [];
      const now = new Date().toISOString();
      const profile = await getProfile();
      const defaultResume = String(
        b.resume_version || row.recommendedResume || profile.resume_versions[0]?.name || 'ATS Plain-Text Standard Resume',
      );

      let applicationId = 0;
      await db.transaction(async (tx) => {
        await tx.update(jobs).set({ status: 'Approved', updatedAt: now }).where(eq(jobs.id, jobId));

        const existingApps = await tx.select().from(applications).where(eq(applications.jobId, jobId)).limit(1);
        const existingApp = existingApps[0];
        if (!existingApp) {
          const [inserted] = await tx
            .insert(applications)
            .values({
              jobId,
              companyName: row.companyName,
              jobTitle: row.title,
              jobUrl: row.jobUrl,
              jobSource: row.sourceName,
              matchScore: row.matchScore ?? null,
              resumeVersion: defaultResume,
              preparedFieldsJson: JSON.stringify(
                Array.isArray(b.prepared_fields) ? b.prepared_fields : buildVerifiedApplicationFields(profile, defaultResume),
              ),
              missingInfoJson: JSON.stringify(
                Array.isArray(b.missing_info)
                  ? b.missing_info
                  : detectBaselineMissingInfo(profile, {
                      title: row.title,
                      companyName: row.companyName,
                      location: row.location || '',
                      workMode: row.workMode || '',
                      salaryInfo: row.salaryInfo || '',
                      experienceRequired: row.experienceRequired || '',
                      sourceName: row.sourceName,
                      descriptionText: row.descriptionText || '',
                    }),
              ),
              approvedAt: now,
              status: 'Approved',
              createdAt: now,
              updatedAt: now,
            })
            .returning({ id: applications.id });
          applicationId = inserted.id;
        } else {
          applicationId = existingApp.id;
          await tx
            .update(applications)
            .set({
              status: 'Approved',
              approvedAt: existingApp.approvedAt || now,
              resumeVersion: b.resume_version !== undefined ? String(b.resume_version) : existingApp.resumeVersion,
              coverLetter: b.cover_letter !== undefined ? String(b.cover_letter) : existingApp.coverLetter,
              screeningQaJson: Array.isArray(b.screening_qa)
                ? JSON.stringify(b.screening_qa)
                : existingApp.screeningQaJson || '[]',
              preparedFieldsJson: Array.isArray(b.prepared_fields)
                ? JSON.stringify(b.prepared_fields)
                : existingApp.preparedFieldsJson || '[]',
              missingInfoJson: Array.isArray(b.missing_info)
                ? JSON.stringify(b.missing_info)
                : existingApp.missingInfoJson || '[]',
              updatedAt: now,
            })
            .where(eq(applications.id, applicationId));
        }
      });

      const [currentAppAfterSave] = await db.select().from(applications).where(eq(applications.id, applicationId)).limit(1);
      const alreadyPrepared = Boolean((currentAppAfterSave?.coverLetter || '').trim()) && !b.forceRegenerate;

      let prepError: string | undefined;
      if (!alreadyPrepared && b.prepareWithAi !== false && isGeminiConfigured()) {
        try {
          const prep = await prepareApplicationWithGemini(
            {
              title: row.title,
              companyName: row.companyName,
              location: row.location || '',
              workMode: row.workMode || '',
              salaryInfo: row.salaryInfo || '',
              experienceRequired: row.experienceRequired || '',
              sourceName: row.sourceName,
              descriptionText: row.descriptionText || '',
            },
            profile,
            customQuestions,
          );
          await db
            .update(applications)
            .set({
              resumeVersion: prep.recommendedResume,
              recommendedRationale: prep.resumeRationale,
              coverLetter: prep.coverLetter,
              screeningQaJson: JSON.stringify(prep.screeningAnswers),
              preparedFieldsJson: JSON.stringify(prep.preparedFields),
              missingInfoJson: JSON.stringify(prep.missingInfo),
              updatedAt: new Date().toISOString(),
            })
            .where(eq(applications.id, applicationId));
        } catch (err) {
          prepError = err instanceof Error ? err.message : 'Application preparation failed';
        }
      } else if (!alreadyPrepared && !isGeminiConfigured()) {
        prepError = 'Approved! Add JOB_ASSISTANT_GEMINI_KEY in server secrets to auto-draft tailored cover letters and screening answers.';
      }

      await recordAuditLog({
        eventType: 'approved',
        jobId,
        applicationId,
        actor: 'owner',
        summary: `Approved "${row.title}" at ${row.companyName} for manual review & submission.`,
      });

      const [updatedJob] = await db.select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
      const [updatedApp] = await db.select().from(applications).where(eq(applications.id, applicationId)).limit(1);
      res.json({
        job: serializeJob(updatedJob),
        application: serializeApplication(updatedApp),
        prepError,
      });
    }),
  );

  router.post(
    '/jobs/:id/prepare',
    asyncHandler(async (req: Request, res: Response) => {
      const jobId = Number(req.params['id']);
      const jobRows = await db.select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
      const row = jobRows[0];
      if (!row) {
        res.status(404).json({ error: 'Job not found.' });
        return;
      }
      const allowedStatuses = ['Awaiting Approval', 'Approved', 'Submitted', 'Interview'];
      if (!allowedStatuses.includes(row.status)) {
        res.status(400).json({
          error: 'Queue this job into Pending Approvals or approve it before generating application materials.',
        });
        return;
      }
      if (!isGeminiConfigured()) {
        res.status(503).json({
          error: 'JOB_ASSISTANT_GEMINI_KEY is not configured in server secrets. Set it to generate tailored cover letters and screening answers.',
        });
        return;
      }

      try {
        const customQuestions = Array.isArray(req.body?.questions) ? req.body.questions.map(String).filter(Boolean) : [];
        const profile = await getProfile();
        const now = new Date().toISOString();
        const prep = await prepareApplicationWithGemini(
          {
            title: row.title,
            companyName: row.companyName,
            location: row.location || '',
            workMode: row.workMode || '',
            salaryInfo: row.salaryInfo || '',
            experienceRequired: row.experienceRequired || '',
            sourceName: row.sourceName,
            descriptionText: row.descriptionText || '',
          },
          profile,
          customQuestions,
        );

        const existingApps = await db.select().from(applications).where(eq(applications.jobId, jobId)).limit(1);
        const existingApp = existingApps[0];
        let applicationId = 0;
        if (!existingApp) {
          const [inserted] = await db
            .insert(applications)
            .values({
              jobId,
              companyName: row.companyName,
              jobTitle: row.title,
              jobUrl: row.jobUrl,
              jobSource: row.sourceName,
              matchScore: row.matchScore ?? null,
              resumeVersion: prep.recommendedResume,
              recommendedRationale: prep.resumeRationale,
              coverLetter: prep.coverLetter,
              screeningQaJson: JSON.stringify(prep.screeningAnswers),
              preparedFieldsJson: JSON.stringify(prep.preparedFields),
              missingInfoJson: JSON.stringify(prep.missingInfo),
              status: row.status,
              createdAt: now,
              updatedAt: now,
            })
            .returning({ id: applications.id });
          applicationId = inserted.id;
        } else {
          applicationId = existingApp.id;
          await db
            .update(applications)
            .set({
              resumeVersion: prep.recommendedResume,
              recommendedRationale: prep.resumeRationale,
              coverLetter: prep.coverLetter,
              screeningQaJson: JSON.stringify(prep.screeningAnswers),
              preparedFieldsJson: JSON.stringify(prep.preparedFields),
              missingInfoJson: JSON.stringify(prep.missingInfo),
              updatedAt: now,
            })
            .where(eq(applications.id, applicationId));
        }

        await recordAuditLog({
          eventType: 'auto_prep_ready',
          jobId,
          applicationId,
          actor: 'owner',
          summary: `Prepared/regenerated tailored application package for "${row.title}" at ${row.companyName}.`,
        });

        const [updatedApp] = await db.select().from(applications).where(eq(applications.id, applicationId)).limit(1);
        res.json({ application: serializeApplication(updatedApp) });
      } catch (err) {
        res.status(502).json({ error: err instanceof Error ? err.message : 'Application preparation failed.' });
      }
    }),
  );

  // ---- Applications Tracker ----
  router.get(
    '/applications',
    asyncHandler(async (_req: Request, res: Response) => {
      const rows = await db.select().from(applications).orderBy(desc(applications.updatedAt));
      res.json({ applications: rows.map(serializeApplication) });
    }),
  );

  router.patch(
    '/applications/:id',
    asyncHandler(async (req: Request, res: Response) => {
      const appId = Number(req.params['id']);
      const rows = await db.select().from(applications).where(eq(applications.id, appId)).limit(1);
      const existing = rows[0];
      if (!existing) {
        res.status(404).json({ error: 'Application record not found.' });
        return;
      }

      const b = req.body || {};
      const requestedStatus = b.status ? String(b.status) : existing.status;
      if (!(VALID_STATUSES as readonly string[]).includes(requestedStatus)) {
        res.status(400).json({ error: 'Invalid status.' });
        return;
      }
      if (requestedStatus === 'Submitted' && !existing.submittedConfirmedAt) {
        res.status(400).json({
          error: 'Use the explicit Confirm Application Submitted action after submitting on the official portal.',
        });
        return;
      }

      const now = new Date().toISOString();
      const resumeVersion = b.resume_version !== undefined ? String(b.resume_version) : existing.resumeVersion;
      const coverLetter = b.cover_letter !== undefined ? String(b.cover_letter) : existing.coverLetter;
      const notes = b.notes !== undefined ? String(b.notes) : existing.notes;
      const screeningJson = Array.isArray(b.screening_qa)
        ? JSON.stringify(
            b.screening_qa.map((item: Record<string, unknown>) => ({
              question: String(item['question'] || ''),
              answer: String(item['answer'] || ''),
            })),
          )
        : existing.screeningQaJson || '[]';
      const preparedFieldsJson = Array.isArray(b.prepared_fields)
        ? JSON.stringify(
            b.prepared_fields.map((item: Record<string, unknown>) => ({
              fieldName: String(item['fieldName'] || ''),
              fieldValue: String(item['fieldValue'] || ''),
              sourceBasis: String(item['sourceBasis'] || 'Owner edited'),
            })),
          )
        : existing.preparedFieldsJson || '[]';
      const missingInfoJson = Array.isArray(b.missing_info)
        ? JSON.stringify(
            b.missing_info.map((item: Record<string, unknown>) => ({
              fieldKey: String(item['fieldKey'] || ''),
              question: String(item['question'] || ''),
              reason: String(item['reason'] || ''),
              ownerResponse: item['ownerResponse'] !== undefined ? String(item['ownerResponse']) : '',
            })),
          )
        : existing.missingInfoJson || '[]';

      await db.transaction(async (tx) => {
        await tx
          .update(applications)
          .set({
            resumeVersion,
            coverLetter,
            screeningQaJson: screeningJson,
            preparedFieldsJson,
            missingInfoJson,
            notes,
            status: requestedStatus,
            updatedAt: now,
          })
          .where(eq(applications.id, appId));
        await tx.update(jobs).set({ status: requestedStatus, updatedAt: now }).where(eq(jobs.id, existing.jobId));
      });

      if (b.status && b.status !== existing.status && ['Interview', 'Rejected', 'Withdrawn'].includes(requestedStatus)) {
        const settingsRows = await db.select().from(integrationSettings).where(eq(integrationSettings.id, 1)).limit(1);
        await sendWhatsAppNotification({
          jobId: existing.jobId,
          eventType: 'status_update',
          templateName: settingsRows[0]?.whatsappTemplateStatus || 'prarts_application_status',
          bodyParams: [existing.jobTitle, existing.companyName, requestedStatus],
          messagePreview: `PRARTS AI Job Assistant: Application status updated to ${requestedStatus} for ${existing.jobTitle} at ${existing.companyName}.`,
        });
      }

      const [updated] = await db.select().from(applications).where(eq(applications.id, appId)).limit(1);
      res.json({ application: serializeApplication(updated) });
    }),
  );

  router.post(
    '/applications/:id/confirm-submitted',
    asyncHandler(async (req: Request, res: Response) => {
      const appId = Number(req.params['id']);
      const rows = await db.select().from(applications).where(eq(applications.id, appId)).limit(1);
      const existing = rows[0];
      if (!existing) {
        res.status(404).json({ error: 'Application record not found.' });
        return;
      }
      if (!existing.approvedAt && existing.status !== 'Approved') {
        res.status(400).json({ error: 'Application must be approved before submission can be confirmed.' });
        return;
      }

      const now = new Date().toISOString();
      const appDate =
        typeof req.body?.applicationDate === 'string' && req.body.applicationDate.trim()
          ? req.body.applicationDate.trim()
          : now.slice(0, 10);

      await db.transaction(async (tx) => {
        await tx
          .update(applications)
          .set({
            status: 'Submitted',
            applicationDate: appDate,
            submittedConfirmedAt: now,
            updatedAt: now,
          })
          .where(eq(applications.id, appId));
        await tx.update(jobs).set({ status: 'Submitted', updatedAt: now }).where(eq(jobs.id, existing.jobId));
      });

      const settingsRows = await db.select().from(integrationSettings).where(eq(integrationSettings.id, 1)).limit(1);
      const wa = await sendWhatsAppNotification({
        jobId: existing.jobId,
        eventType: 'submitted_confirmed',
        templateName: settingsRows[0]?.whatsappTemplateStatus || 'prarts_application_status',
        bodyParams: [existing.jobTitle, existing.companyName, 'Submitted'],
        messagePreview: `PRARTS AI Job Assistant: Confirmed submission recorded for ${existing.jobTitle} at ${existing.companyName} on ${appDate}.`,
      });

      await recordAuditLog({
        eventType: 'submitted_confirmed',
        jobId: existing.jobId,
        applicationId: appId,
        actor: 'owner',
        summary: `Confirmed manual submission for "${existing.jobTitle}" at ${existing.companyName} on ${appDate}.`,
      });

      const [updated] = await db.select().from(applications).where(eq(applications.id, appId)).limit(1);
      res.json({ application: serializeApplication(updated), whatsappResult: wa });
    }),
  );

  // ---- Authorized Job Alert Email Ingestion ----
  router.post(
    '/ingest/email-alert',
    asyncHandler(async (req: Request, res: Response) => {
      const rawEmail = String(req.body?.rawEmail || req.body?.html || req.body?.text || '').trim();
      const platform = typeof req.body?.platform === 'string' ? req.body.platform.trim() : undefined;
      const subject = typeof req.body?.subject === 'string' ? req.body.subject.trim() : undefined;
      const from = typeof req.body?.from === 'string' ? req.body.from.trim() : undefined;
      const runAi = req.body?.runAiMatch !== false && isGeminiConfigured();

      if (!rawEmail) {
        res.status(400).json({ error: 'Paste or supply alert email content containing job links.' });
        return;
      }

      const parsedResult = parseEmailAlertContent(rawEmail, platform, { subject, from });
      const parseErrors = [...parsedResult.parseErrors];

      if (parsedResult.candidates.length === 0) {
        res.status(400).json({
          error: parseErrors[0] || 'No valid job URLs found in the pasted alert email content.',
          detectedPlatform: parsedResult.detectedPlatform,
          parseErrors,
        });
        return;
      }

      const insertedJobs: unknown[] = [];
      const matchingResults: Array<Record<string, unknown>> = [];
      let duplicates = 0;
      let expired = 0;
      let locationExcluded = 0;
      let aiNotice = '';

      for (const c of parsedResult.candidates) {
        try {
          await validateOutboundUrl(c.jobUrl);
        } catch (err) {
          parseErrors.push(`Skipped URL "${c.jobUrl}": ${err instanceof Error ? err.message : 'blocked'}`);
          continue;
        }
        const outcome = await storeCandidateAndMatch(c, { runAiMatch: runAi, actor: 'owner', notifyWhatsApp: true });
        if (outcome.outcome === 'inserted' && outcome.jobId) {
          const [row] = await db.select().from(jobs).where(eq(jobs.id, outcome.jobId)).limit(1);
          insertedJobs.push(serializeJob(row));
          matchingResults.push({
            id: outcome.jobId,
            title: outcome.title,
            company_name: outcome.companyName,
            source_name: outcome.sourceName,
            source_category: outcome.sourceCategory,
            region_bucket: outcome.regionBucket,
            match_score: outcome.matchScore ?? null,
            is_relevant: outcome.isRelevant ?? null,
            status: outcome.status,
            autoPrepared: Boolean(outcome.autoPrepared),
            whatsappStatus: outcome.whatsappStatus || null,
            aiError: outcome.aiError || null,
          });
          if (outcome.aiError) aiNotice = outcome.aiError;
        } else if (outcome.outcome === 'duplicate') {
          duplicates += 1;
        } else if (outcome.outcome === 'expired') {
          expired += 1;
        } else if (outcome.outcome === 'location_excluded') {
          locationExcluded += 1;
        }
      }

      await recordAuditLog({
        eventType: 'email_alert_ingest',
        actor: 'owner',
        summary: `Manual alert email import (${parsedResult.detectedPlatform}): parsed ${parsedResult.candidates.length}, inserted ${insertedJobs.length}, duplicates ${duplicates}, non-India skipped ${locationExcluded}, expired ${expired}.`,
        details: { detectedPlatform: parsedResult.detectedPlatform, parseErrorsCount: parseErrors.length, locationExcluded },
      });

      res.json({
        detectedPlatform: parsedResult.detectedPlatform,
        parsed: parsedResult.candidates.length,
        parseErrors,
        inserted: insertedJobs.length,
        duplicates,
        expired,
        locationExcluded,
        jobs: insertedJobs,
        matchingResults,
        aiNotice,
      });
    }),
  );

  // ---- Discovery Sources ----
  router.get(
    '/sources',
    asyncHandler(async (_req: Request, res: Response) => {
      const rows = await db
        .select()
        .from(discoverySources)
        .orderBy(
          sql`CASE
            WHEN ${discoverySources.sourcePlatform} IN ('LinkedIn', 'LinkedIn Alert') THEN 1
            WHEN ${discoverySources.sourcePlatform} IN ('Naukri', 'Naukri Alert') THEN 2
            WHEN ${discoverySources.sourcePlatform} IN ('Company Careers', 'Company Career Page')
              OR ${discoverySources.sourceType} IN ('greenhouse_api', 'lever_api', 'career_page_feed', 'rss_atom') THEN 3
            ELSE 4
          END ASC`,
          asc(discoverySources.id),
        );
      res.json({
        sources: rows.map((r) => ({
          id: r.id,
          name: r.name,
          source_type: r.sourceType,
          source_platform: r.sourcePlatform,
          endpoint_url: r.endpointUrl,
          enabled: Number(r.enabled) === 1,
          last_checked_at: r.lastCheckedAt || '',
          last_status: r.lastStatus || '',
          last_error: r.lastError || '',
        })),
      });
    }),
  );

  router.post(
    '/sources',
    asyncHandler(async (req: Request, res: Response) => {
      try {
        const b = req.body || {};
        const name = String(b.name || '').trim();
        const sourceType = String(b.source_type || '').trim();
        const sourcePlatform = String(b.source_platform || 'Company Career Page').trim();
        const endpointUrl = String(b.endpoint_url || '').trim();
        const allowedTypes = ['rss_atom', 'greenhouse_api', 'lever_api', 'career_page_feed', 'remotive_api', 'arbeitnow_api'];
        if (!name || !allowedTypes.includes(sourceType)) {
          res.status(400).json({ error: 'Invalid source name or source type.' });
          return;
        }
        await validateOutboundUrl(endpointUrl);
        const [created] = await db
          .insert(discoverySources)
          .values({
            name: name.slice(0, 120),
            sourceType,
            sourcePlatform: sourcePlatform.slice(0, 80),
            endpointUrl,
            configJson: '{}',
            enabled: 1,
            createdAt: new Date().toISOString(),
          })
          .returning();
        res.status(201).json({ source: created });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to add source.' });
      }
    }),
  );

  router.patch(
    '/sources/:id',
    asyncHandler(async (req: Request, res: Response) => {
      const id = Number(req.params['id']);
      const enabled = req.body?.enabled ? 1 : 0;
      const updated = await db
        .update(discoverySources)
        .set({ enabled })
        .where(eq(discoverySources.id, id))
        .returning({ id: discoverySources.id });
      if (updated.length === 0) {
        res.status(404).json({ error: 'Source not found.' });
        return;
      }
      res.json({ ok: true });
    }),
  );

  router.delete(
    '/sources/:id',
    asyncHandler(async (req: Request, res: Response) => {
      const id = Number(req.params['id']);
      await db.delete(discoverySources).where(eq(discoverySources.id, id));
      res.json({ ok: true });
    }),
  );

  // ---- Scheduler ----
  router.post(
    '/scheduler/run',
    asyncHandler(async (_req: Request, res: Response) => {
      const result = await runDiscoveryAndMatchingCycle('manual');
      res.json(result);
    }),
  );

  // ---- Integration Settings & WhatsApp Testing ----
  router.get(
    '/settings',
    asyncHandler(async (_req: Request, res: Response) => {
      const [settingsRows, logs] = await Promise.all([
        db.select().from(integrationSettings).where(eq(integrationSettings.id, 1)).limit(1),
        db.select().from(notificationLogs).orderBy(desc(notificationLogs.id)).limit(20),
      ]);
      const s = settingsRows[0];
      res.json({
        settings: {
          min_match_score_notify: Number(s?.minMatchScoreNotify ?? DEFAULT_HIGH_MATCH_THRESHOLD),
          whatsapp_opt_in: Number(s?.whatsappOptIn ?? 0) === 1,
          whatsapp_recipient_phone: s?.whatsappRecipientPhone || '',
          whatsapp_template_new_match: s?.whatsappTemplateNewMatch || '',
          whatsapp_template_approval: s?.whatsappTemplateApproval || '',
          whatsapp_template_prep: s?.whatsappTemplatePrep || '',
          whatsapp_template_status: s?.whatsappTemplateStatus || '',
          whatsapp_template_lang: s?.whatsappTemplateLang || 'en',
          schedule_enabled: Number(s?.scheduleEnabled ?? 1) === 1,
          schedule_interval_minutes: Number(s?.scheduleIntervalMinutes ?? DEFAULT_SCHEDULER_INTERVAL_MINUTES),
          last_scheduled_run_at: s?.lastScheduledRunAt || '',
          next_scheduled_run_at: s?.nextScheduledRunAt || '',
        },
        envStatus: {
          geminiConfigured: isGeminiConfigured(),
          whatsapp: getWhatsAppEnvStatus(),
          emailWebhookConfigured: Boolean(process.env['JOB_ALERT_WEBHOOK_SECRET']?.trim()),
          cronSecretConfigured: Boolean(process.env['SCHEDULER_CRON_SECRET']?.trim()),
          oidcSchedulerConfigured: Boolean(process.env['SCHEDULER_OIDC_EMAIL']?.trim()),
          appUrlConfigured: Boolean((process.env['APP_URL'] || process.env['PUBLIC_APP_URL'] || '').trim()),
        },
        notificationLogs: logs.map(serializeNotificationLog),
      });
    }),
  );

  router.put(
    '/settings',
    asyncHandler(async (req: Request, res: Response) => {
      const b = req.body || {};
      const rows = await db.select().from(integrationSettings).where(eq(integrationSettings.id, 1)).limit(1);
      const current = rows[0];
      const rawThreshold = Number(
        b.min_match_score_notify ?? current?.minMatchScoreNotify ?? DEFAULT_HIGH_MATCH_THRESHOLD,
      );
      const threshold = Number.isFinite(rawThreshold)
        ? Math.max(0, Math.min(100, Math.round(rawThreshold)))
        : DEFAULT_HIGH_MATCH_THRESHOLD;
      const optIn = b.whatsapp_opt_in !== undefined ? (b.whatsapp_opt_in ? 1 : 0) : Number(current?.whatsappOptIn ?? 0);
      const phone =
        b.whatsapp_recipient_phone !== undefined
          ? normalizeWhatsAppNumber(String(b.whatsapp_recipient_phone))
          : current?.whatsappRecipientPhone || '';
      if (
        b.whatsapp_recipient_phone !== undefined &&
        String(b.whatsapp_recipient_phone).trim() &&
        !isValidWhatsAppRecipient(String(b.whatsapp_recipient_phone))
      ) {
        res.status(400).json({ error: 'Enter a valid WhatsApp number with country code (10–15 digits).' });
        return;
      }
      const rawInterval = Number(
        b.schedule_interval_minutes ?? current?.scheduleIntervalMinutes ?? DEFAULT_SCHEDULER_INTERVAL_MINUTES,
      );
      const interval = Number.isFinite(rawInterval)
        ? Math.max(15, Math.min(1440, Math.round(rawInterval)))
        : DEFAULT_SCHEDULER_INTERVAL_MINUTES;
      const scheduleEnabled =
        b.schedule_enabled !== undefined ? (b.schedule_enabled ? 1 : 0) : Number(current?.scheduleEnabled ?? 1);

      await db
        .update(integrationSettings)
        .set({
          minMatchScoreNotify: threshold,
          whatsappOptIn: optIn,
          whatsappRecipientPhone: phone ? (phone.startsWith('+') ? phone : `+${phone}`) : '',
          whatsappTemplateNewMatch: String(
            b.whatsapp_template_new_match ?? current?.whatsappTemplateNewMatch ?? 'prarts_new_job_match',
          )
            .trim()
            .slice(0, 120),
          whatsappTemplateApproval: String(
            b.whatsapp_template_approval ?? current?.whatsappTemplateApproval ?? 'prarts_job_approval_needed',
          )
            .trim()
            .slice(0, 120),
          whatsappTemplatePrep: String(
            b.whatsapp_template_prep ?? current?.whatsappTemplatePrep ?? 'prarts_application_ready',
          )
            .trim()
            .slice(0, 120),
          whatsappTemplateStatus: String(
            b.whatsapp_template_status ?? current?.whatsappTemplateStatus ?? 'prarts_application_status',
          )
            .trim()
            .slice(0, 120),
          whatsappTemplateLang:
            String(b.whatsapp_template_lang ?? current?.whatsappTemplateLang ?? 'en')
              .trim()
              .slice(0, 16) || 'en',
          scheduleEnabled,
          scheduleIntervalMinutes: interval,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(integrationSettings.id, 1));

      await updateSchedulerNextRunMetadata(interval);
      await recordAuditLog({
        eventType: 'settings_updated',
        actor: 'owner',
        summary: `Updated settings (threshold ${threshold}%, scheduler ${scheduleEnabled ? `${interval}m` : 'paused'}, WhatsApp opt-in ${optIn ? 'enabled' : 'disabled'}).`,
      });
      res.json({ ok: true });
    }),
  );

  router.post(
    '/notifications/test',
    asyncHandler(async (_req: Request, res: Response) => {
      const settingsRows = await db.select().from(integrationSettings).where(eq(integrationSettings.id, 1)).limit(1);
      const templateName = settingsRows[0]?.whatsappTemplateNewMatch || 'prarts_new_job_match';
      const result = await sendWhatsAppNotification({
        eventType: 'test',
        templateName,
        bodyParams: ['Senior Graphic Designer (Connection Test)', 'PRARTS Test Verification', '92%'],
        messagePreview:
          'PRARTS AI Job Assistant: Test notification from your private job assistant dashboard.',
      });
      const statusCode = result.status === 'sent' ? 200 : result.status === 'failed' ? 502 : 400;
      res.status(statusCode).json(result);
    }),
  );

  return router;
}
