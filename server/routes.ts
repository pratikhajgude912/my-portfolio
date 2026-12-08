import crypto from 'node:crypto';
import express from 'express';
import type { Request, Response } from 'express';
import {
  AI_MODEL_NAME,
  analyzeJobWithGemini,
  isGeminiConfigured,
  prepareApplicationWithGemini,
} from './ai.ts';
import {
  checkLoginRateLimit,
  claimFirstRunPassword,
  clearLoginAttempts,
  createSessionToken,
  getAuthStatus,
  recordFailedLogin,
  requireOwnerAuth,
  updateOwnerPassword,
  verifyOwnerPassword,
  verifySessionToken,
} from './auth.ts';
import { db, getProfile, safeJsonArray, safeJsonValue, VALID_STATUSES } from './db.ts';
import type { JobStatus } from './db.ts';
import {
  inspectManualJobUrl,
  parseEmailAlertContent,
  storeCandidateAndMatch,
} from './discovery.ts';
import { refreshSchedulerTimer, runDiscoveryAndMatchingCycle } from './scheduler.ts';
import { validateOutboundUrl } from './security.ts';
import { getWhatsAppEnvStatus, normalizeWhatsAppNumber, sendWhatsAppNotification } from './whatsapp.ts';

function getClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || 'unknown';
}

function serializeJob(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    source_id: row.source_id ? Number(row.source_id) : null,
    source_name: String(row.source_name),
    company_name: String(row.company_name),
    title: String(row.title),
    job_url: String(row.job_url),
    location: String(row.location || ''),
    work_mode: String(row.work_mode || ''),
    salary_info: String(row.salary_info || ''),
    posted_at: String(row.posted_at || ''),
    expires_at: String(row.expires_at || ''),
    is_expired: Number(row.is_expired) === 1,
    description_text: String(row.description_text || ''),
    responsibilities: safeJsonArray(String(row.responsibilities_json || '[]')),
    match_score: row.match_score === null || row.match_score === undefined ? null : Number(row.match_score),
    matching_skills: safeJsonArray(String(row.matching_skills_json || '[]')),
    missing_skills: safeJsonArray(String(row.missing_skills_json || '[]')),
    experience_suitability: String(row.experience_suitability || ''),
    recommended_resume: String(row.recommended_resume || ''),
    ai_rationale: String(row.ai_rationale || ''),
    ai_model: String(row.ai_model || ''),
    status: String(row.status),
    is_saved: Number(row.is_saved) === 1,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function serializeApplication(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    job_id: Number(row.job_id),
    company_name: String(row.company_name),
    job_title: String(row.job_title),
    job_url: String(row.job_url),
    job_source: String(row.job_source),
    match_score: row.match_score === null || row.match_score === undefined ? null : Number(row.match_score),
    resume_version: String(row.resume_version || ''),
    recommended_rationale: String(row.recommended_rationale || ''),
    cover_letter: String(row.cover_letter || ''),
    screening_qa: safeJsonValue<Array<{ question: string; answer: string }>>(String(row.screening_qa_json || '[]'), []),
    application_date: String(row.application_date || ''),
    approved_at: String(row.approved_at || ''),
    submitted_confirmed_at: String(row.submitted_confirmed_at || ''),
    status: String(row.status),
    notes: String(row.notes || ''),
    updated_at: String(row.updated_at),
  };
}

function constantTimeHeaderMatch(headerVal: string | undefined, expectedEnv: string | undefined): boolean {
  if (!headerVal || !expectedEnv || !expectedEnv.trim()) return false;
  const a = crypto.createHash('sha256').update(headerVal.trim()).digest();
  const b = crypto.createHash('sha256').update(expectedEnv.trim()).digest();
  return crypto.timingSafeEqual(a, b);
}

export function createJobAssistantRouter() {
  const router = express.Router();

  router.use((_req, res, next) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // ---- Authentication Endpoints ----
  router.get('/auth/status', (req: Request, res: Response) => {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const authenticated = token ? verifySessionToken(token) : false;
    res.json({ ...getAuthStatus(), authenticated });
  });

  router.post('/auth/setup', (req: Request, res: Response) => {
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const result = claimFirstRunPassword(password);
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }
    const session = createSessionToken();
    res.json({ ok: true, token: session.token, expiresAt: session.expiresAt });
  });

  router.post('/auth/login', (req: Request, res: Response) => {
    const ip = getClientIp(req);
    const rate = checkLoginRateLimit(ip);
    if (!rate.allowed) {
      res.status(429).json({
        error: `Too many failed attempts. Try again in ${rate.retryAfterSec} seconds.`,
      });
      return;
    }
    const status = getAuthStatus();
    if (status.needsSetup) {
      res.status(400).json({ error: 'Dashboard password has not been set up yet.' });
      return;
    }
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!verifyOwnerPassword(password)) {
      recordFailedLogin(ip);
      res.status(401).json({ error: 'Invalid password.' });
      return;
    }
    clearLoginAttempts(ip);
    const session = createSessionToken();
    res.json({ ok: true, token: session.token, expiresAt: session.expiresAt });
  });

  // ---- External Secret-Authenticated Ingestion / Cron Webhooks (Fail-Closed) ----
  router.post('/ingest/email-alert-webhook', async (req: Request, res: Response) => {
    const secret = process.env.JOB_ALERT_WEBHOOK_SECRET;
    if (!secret || !secret.trim()) {
      res.status(503).json({ error: 'JOB_ALERT_WEBHOOK_SECRET is not configured on the server.' });
      return;
    }
    const provided = typeof req.headers['x-webhook-secret'] === 'string' ? req.headers['x-webhook-secret'] : undefined;
    if (!constantTimeHeaderMatch(provided, secret)) {
      res.status(401).json({ error: 'Unauthorized webhook request.' });
      return;
    }
    const rawEmail = String(req.body?.rawEmail || req.body?.text || req.body?.html || '');
    const platformHint = typeof req.body?.platform === 'string' ? req.body.platform : undefined;
    const candidates = parseEmailAlertContent(rawEmail, platformHint);
    let inserted = 0;
    let duplicates = 0;
    let expired = 0;
    for (const c of candidates) {
      const outcome = await storeCandidateAndMatch(c, { runAiMatch: isGeminiConfigured() });
      if (outcome.outcome === 'inserted') inserted += 1;
      else if (outcome.outcome === 'duplicate') duplicates += 1;
      else if (outcome.outcome === 'expired') expired += 1;
    }
    res.json({ ok: true, parsed: candidates.length, inserted, duplicates, expired });
  });

  router.post('/scheduler/cron', async (req: Request, res: Response) => {
    const secret = process.env.SCHEDULER_CRON_SECRET;
    if (!secret || !secret.trim()) {
      res.status(503).json({ error: 'SCHEDULER_CRON_SECRET is not configured on the server.' });
      return;
    }
    const provided = typeof req.headers['x-cron-secret'] === 'string' ? req.headers['x-cron-secret'] : undefined;
    if (!constantTimeHeaderMatch(provided, secret)) {
      res.status(401).json({ error: 'Unauthorized cron trigger.' });
      return;
    }
    const result = await runDiscoveryAndMatchingCycle('cron');
    res.json(result);
  });

  // ---- All Routes Below Require Verified Owner Bearer Session ----
  router.use(requireOwnerAuth);

  router.post('/auth/password', (req: Request, res: Response) => {
    const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
    const result = updateOwnerPassword(currentPassword, newPassword);
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }
    res.json({ ok: true });
  });

  // ---- Overview ----
  router.get('/overview', (_req: Request, res: Response) => {
    const counts = db
      .prepare(`
        SELECT
          COUNT(*) AS totalJobs,
          SUM(CASE WHEN status IN ('Matched', 'Awaiting Approval') THEN 1 ELSE 0 END) AS matchedJobs,
          SUM(CASE WHEN status = 'Awaiting Approval' THEN 1 ELSE 0 END) AS pendingApprovals,
          SUM(CASE WHEN status = 'Approved' THEN 1 ELSE 0 END) AS approvedReady,
          SUM(CASE WHEN status = 'Submitted' THEN 1 ELSE 0 END) AS submittedCount,
          SUM(CASE WHEN status = 'Interview' THEN 1 ELSE 0 END) AS interviewCount,
          SUM(CASE WHEN is_saved = 1 THEN 1 ELSE 0 END) AS savedCount
        FROM jobs
      `)
      .get() as Record<string, number | null>;

    const recentJobs = (db.prepare('SELECT * FROM jobs ORDER BY updated_at DESC LIMIT 6').all() as Array<Record<string, unknown>>).map(
      serializeJob,
    );
    const recentNotifications = db.prepare('SELECT * FROM notification_logs ORDER BY id DESC LIMIT 8').all();
    const recentRuns = db.prepare('SELECT * FROM scheduler_logs ORDER BY id DESC LIMIT 5').all();
    const settings = db.prepare('SELECT * FROM integration_settings WHERE id = 1').get() as Record<string, unknown>;

    res.json({
      stats: {
        totalJobs: Number(counts.totalJobs ?? 0),
        matchedJobs: Number(counts.matchedJobs ?? 0),
        pendingApprovals: Number(counts.pendingApprovals ?? 0),
        approvedReady: Number(counts.approvedReady ?? 0),
        submittedCount: Number(counts.submittedCount ?? 0),
        interviewCount: Number(counts.interviewCount ?? 0),
        savedCount: Number(counts.savedCount ?? 0),
      },
      integrations: {
        geminiConfigured: isGeminiConfigured(),
        geminiModel: AI_MODEL_NAME,
        whatsapp: getWhatsAppEnvStatus(),
        whatsappOptIn: Number(settings.whatsapp_opt_in) === 1,
        emailAlertWebhookConfigured: Boolean(process.env.JOB_ALERT_WEBHOOK_SECRET?.trim()),
        cronSecretConfigured: Boolean(process.env.SCHEDULER_CRON_SECRET?.trim()),
        envPasswordActive: Boolean(process.env.JOB_ASSISTANT_PASSWORD?.trim()),
      },
      recentJobs,
      recentNotifications,
      recentRuns,
    });
  });

  // ---- Profile ----
  router.get('/profile', (_req: Request, res: Response) => {
    res.json(getProfile());
  });

  router.put('/profile', (req: Request, res: Response) => {
    const b = req.body || {};
    const current = getProfile();
    const toStringArray = (val: unknown, fallback: string[]) =>
      Array.isArray(val) ? val.map((x) => String(x).trim()).filter(Boolean).slice(0, 40) : fallback;

    const resumeVersions = Array.isArray(b.resume_versions)
      ? b.resume_versions
          .map((r: Record<string, unknown>, idx: number) => ({
            id: String(r.id || `resume-${idx + 1}`).slice(0, 60),
            name: String(r.name || '').trim().slice(0, 140),
            focus: String(r.focus || '').trim().slice(0, 300),
            fileRef: String(r.fileRef || '').trim().slice(0, 200),
          }))
          .filter((r: { name: string }) => r.name.length > 0)
      : current.resume_versions;

    const yearsExp = Number(b.years_experience);
    const cleanYears = Number.isFinite(yearsExp) && yearsExp >= 0 && yearsExp <= 60 ? yearsExp : current.years_experience;

    db.prepare(`
      UPDATE profile SET
        full_name = ?, headline = ?, email = ?, phone = ?, location = ?,
        portfolio_url = ?, linkedin_url = ?, behance_url = ?, years_experience = ?,
        target_roles_json = ?, skills_json = ?, tools_json = ?,
        preferred_locations_json = ?, work_modes_json = ?, salary_expectation = ?,
        resume_versions_json = ?, experience_summary = ?, education_summary = ?,
        updated_at = ?
      WHERE id = 1
    `).run(
      String(b.full_name ?? current.full_name).trim().slice(0, 120),
      String(b.headline ?? current.headline).trim().slice(0, 220),
      String(b.email ?? current.email).trim().slice(0, 160),
      String(b.phone ?? current.phone).trim().slice(0, 60),
      String(b.location ?? current.location).trim().slice(0, 160),
      String(b.portfolio_url ?? current.portfolio_url).trim().slice(0, 300),
      String(b.linkedin_url ?? current.linkedin_url).trim().slice(0, 300),
      String(b.behance_url ?? current.behance_url).trim().slice(0, 300),
      cleanYears,
      JSON.stringify(toStringArray(b.target_roles, current.target_roles)),
      JSON.stringify(toStringArray(b.skills, current.skills)),
      JSON.stringify(toStringArray(b.tools, current.tools)),
      JSON.stringify(toStringArray(b.preferred_locations, current.preferred_locations)),
      JSON.stringify(toStringArray(b.work_modes, current.work_modes)),
      String(b.salary_expectation ?? current.salary_expectation).trim().slice(0, 200),
      JSON.stringify(resumeVersions),
      String(b.experience_summary ?? current.experience_summary).trim().slice(0, 8000),
      String(b.education_summary ?? current.education_summary).trim().slice(0, 4000),
      new Date().toISOString(),
    );

    res.json(getProfile());
  });

  // ---- Jobs ----
  router.get('/jobs', (req: Request, res: Response) => {
    const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    const saved = req.query.saved === '1' || req.query.saved === 'true';
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase() : '';
    const minScore = req.query.minScore ? Number(req.query.minScore) : null;

    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (status && (VALID_STATUSES as readonly string[]).includes(status)) {
      clauses.push('status = ?');
      params.push(status);
    }
    if (saved) {
      clauses.push('is_saved = 1');
    }
    if (minScore !== null && Number.isFinite(minScore)) {
      clauses.push('COALESCE(match_score, 0) >= ?');
      params.push(minScore);
    }
    if (q) {
      clauses.push('(LOWER(title) LIKE ? OR LOWER(company_name) LIKE ? OR LOWER(location) LIKE ? OR LOWER(source_name) LIKE ?)');
      const like = `%${q}%`;
      params.push(like, like, like, like);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db
      .prepare(`SELECT * FROM jobs ${whereSql} ORDER BY COALESCE(match_score, -1) DESC, updated_at DESC LIMIT 200`)
      .all(...params) as Array<Record<string, unknown>>;

    res.json({ jobs: rows.map(serializeJob) });
  });

  router.post('/jobs/inspect-url', async (req: Request, res: Response) => {
    try {
      const url = String(req.body?.url || '');
      const result = await inspectManualJobUrl(url);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid job URL.' });
    }
  });

  router.post('/jobs/manual', async (req: Request, res: Response) => {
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
          postedAt: new Date().toISOString(),
          expiresAt: String(b.expiresAt || ''),
          descriptionText: descriptionText || `${title} at ${companyName}`,
          sourceName: String(b.sourceName || 'Manual Job URL'),
          sourceId: null,
        },
        { runAiMatch: runAi },
      );

      if (result.outcome === 'duplicate') {
        res.status(409).json({ error: 'This job already exists in your tracker (duplicate prevented).', jobId: result.jobId });
        return;
      }
      if (result.outcome === 'expired') {
        res.status(400).json({ error: 'This job posting is marked as expired or closed.' });
        return;
      }

      const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(result.jobId!) as Record<string, unknown>;
      const settings = db.prepare('SELECT * FROM integration_settings WHERE id = 1').get() as Record<string, unknown>;
      const notifyThreshold = Number(settings.min_match_score_notify ?? 80);

      let whatsappResult = null;
      if (result.matchScore !== null && result.matchScore !== undefined && result.matchScore >= notifyThreshold) {
        whatsappResult = await sendWhatsAppNotification({
          jobId: result.jobId!,
          eventType: 'new_match',
          templateName: String(settings.whatsapp_template_new_match || 'prarts_new_job_match'),
          bodyParams: [title, companyName, `${result.matchScore}%`],
          messagePreview: `PRARTS AI Job Assistant: New job match found. ${title}, ${companyName}, ${result.matchScore}% match. Review and approve your application in your private dashboard.`,
        });
      }

      res.status(201).json({
        job: serializeJob(row),
        aiError: result.aiError,
        whatsappResult,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to add job.' });
    }
  });

  router.post('/jobs/:id/analyze', async (req: Request, res: Response) => {
    const jobId = Number(req.params.id);
    const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId) as Record<string, unknown> | undefined;
    if (!row) {
      res.status(404).json({ error: 'Job not found.' });
      return;
    }
    if (!isGeminiConfigured()) {
      res.status(503).json({
        error: 'GEMINI_API_KEY is not configured in Settings > Secrets. Add your Gemini API key on the server to run AI matching.',
      });
      return;
    }

    try {
      const profile = getProfile();
      const analysis = await analyzeJobWithGemini(
        {
          title: String(row.title),
          companyName: String(row.company_name),
          location: String(row.location || ''),
          workMode: String(row.work_mode || ''),
          salaryInfo: String(row.salary_info || ''),
          sourceName: String(row.source_name),
          descriptionText: String(row.description_text || ''),
        },
        profile,
      );

      const currentStatus = String(row.status);
      const nextStatus =
        currentStatus === 'New' || currentStatus === 'Matched'
          ? analysis.matchScore >= 70
            ? 'Awaiting Approval'
            : 'Matched'
          : currentStatus;

      db.prepare(`
        UPDATE jobs
        SET match_score = ?, matching_skills_json = ?, missing_skills_json = ?,
            experience_suitability = ?, responsibilities_json = ?, location = ?,
            work_mode = ?, salary_info = ?, recommended_resume = ?,
            ai_rationale = ?, ai_model = ?, status = ?, updated_at = ?
        WHERE id = ?
      `).run(
        analysis.matchScore,
        JSON.stringify(analysis.matchingSkills),
        JSON.stringify(analysis.missingOrPreferredSkills),
        analysis.experienceSuitability,
        JSON.stringify(analysis.responsibilities),
        analysis.location,
        analysis.workMode,
        analysis.salaryInfo,
        analysis.recommendedResume,
        analysis.rationale,
        AI_MODEL_NAME,
        nextStatus,
        new Date().toISOString(),
        jobId,
      );

      const updated = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId) as Record<string, unknown>;
      res.json({ job: serializeJob(updated) });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Gemini AI matching request failed.' });
    }
  });

  router.post('/jobs/:id/save', (req: Request, res: Response) => {
    const jobId = Number(req.params.id);
    const row = db.prepare('SELECT id, is_saved FROM jobs WHERE id = ?').get(jobId) as { id: number; is_saved: number } | undefined;
    if (!row) {
      res.status(404).json({ error: 'Job not found.' });
      return;
    }
    const nextSaved = typeof req.body?.saved === 'boolean' ? (req.body.saved ? 1 : 0) : row.is_saved === 1 ? 0 : 1;
    db.prepare('UPDATE jobs SET is_saved = ?, updated_at = ? WHERE id = ?').run(nextSaved, new Date().toISOString(), jobId);
    const updated = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId) as Record<string, unknown>;
    res.json({ job: serializeJob(updated) });
  });

  router.patch('/jobs/:id/status', async (req: Request, res: Response) => {
    const jobId = Number(req.params.id);
    const nextStatus = String(req.body?.status || '') as JobStatus;
    if (!(VALID_STATUSES as readonly string[]).includes(nextStatus)) {
      res.status(400).json({ error: 'Invalid status value.' });
      return;
    }
    if (nextStatus === 'Submitted') {
      res.status(400).json({ error: 'Approval-only safeguard: confirm submission from the Applications tracker after applying on the official site.' });
      return;
    }
    const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId) as Record<string, unknown> | undefined;
    if (!row) {
      res.status(404).json({ error: 'Job not found.' });
      return;
    }
    const now = new Date().toISOString();
    db.prepare('UPDATE jobs SET status = ?, updated_at = ? WHERE id = ?').run(nextStatus, now, jobId);
    db.prepare('UPDATE applications SET status = ?, updated_at = ? WHERE job_id = ?').run(nextStatus, now, jobId);

    const settings = db.prepare('SELECT * FROM integration_settings WHERE id = 1').get() as Record<string, unknown>;
    if (nextStatus === 'Awaiting Approval') {
      await sendWhatsAppNotification({
        jobId,
        eventType: 'awaiting_approval',
        templateName: String(settings.whatsapp_template_approval || 'prarts_job_approval_needed'),
        bodyParams: [String(row.title), String(row.company_name)],
        messagePreview: `PRARTS AI Job Assistant: ${String(row.title)} at ${String(row.company_name)} is awaiting your approval in your private dashboard.`,
      });
    } else if (nextStatus === 'Interview' || nextStatus === 'Rejected' || nextStatus === 'Withdrawn') {
      await sendWhatsAppNotification({
        jobId,
        eventType: 'status_update',
        templateName: String(settings.whatsapp_template_status || 'prarts_application_status'),
        bodyParams: [String(row.title), String(row.company_name), nextStatus],
        messagePreview: `PRARTS AI Job Assistant: Application status updated to ${nextStatus} for ${String(row.title)} at ${String(row.company_name)}.`,
      });
    }

    const updated = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId) as Record<string, unknown>;
    res.json({ job: serializeJob(updated) });
  });

  router.delete('/jobs/:id', (req: Request, res: Response) => {
    const jobId = Number(req.params.id);
    const del = db.prepare('DELETE FROM jobs WHERE id = ?').run(jobId);
    if (del.changes === 0) {
      res.status(404).json({ error: 'Job not found.' });
      return;
    }
    res.json({ ok: true });
  });

  // ---- Approval-Only Application Preparation ----
  router.post('/jobs/:id/approve', async (req: Request, res: Response) => {
    const jobId = Number(req.params.id);
    const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId) as Record<string, unknown> | undefined;
    if (!row) {
      res.status(404).json({ error: 'Job not found.' });
      return;
    }
    const customQuestions = Array.isArray(req.body?.questions) ? req.body.questions.map(String).filter(Boolean) : [];
    const now = new Date().toISOString();

    db.prepare('UPDATE jobs SET status = ?, updated_at = ? WHERE id = ?').run('Approved', now, jobId);

    const existingApp = db.prepare('SELECT * FROM applications WHERE job_id = ?').get(jobId) as Record<string, unknown> | undefined;
    if (!existingApp) {
      db.prepare(`
        INSERT INTO applications (
          job_id, company_name, job_title, job_url, job_source, match_score,
          resume_version, approved_at, status, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Approved', ?)
      `).run(
        jobId,
        String(row.company_name),
        String(row.title),
        String(row.job_url),
        String(row.source_name),
        row.match_score === null ? null : Number(row.match_score),
        String(row.recommended_resume || 'ATS Plain-Text Standard Resume'),
        now,
        now,
      );
    } else {
      db.prepare('UPDATE applications SET status = ?, approved_at = ?, updated_at = ? WHERE job_id = ?').run(
        'Approved',
        String(existingApp.approved_at || now),
        now,
        jobId,
      );
    }

    let prepError: string | undefined;
    if (req.body?.prepareWithAi !== false && isGeminiConfigured()) {
      try {
        const profile = getProfile();
        const prep = await prepareApplicationWithGemini(
          {
            title: String(row.title),
            companyName: String(row.company_name),
            location: String(row.location || ''),
            workMode: String(row.work_mode || ''),
            salaryInfo: String(row.salary_info || ''),
            sourceName: String(row.source_name),
            descriptionText: String(row.description_text || ''),
          },
          profile,
          customQuestions,
        );
        db.prepare(`
          UPDATE applications
          SET resume_version = ?, recommended_rationale = ?, cover_letter = ?, screening_qa_json = ?, updated_at = ?
          WHERE job_id = ?
        `).run(
          prep.recommendedResume,
          prep.resumeRationale,
          prep.coverLetter,
          JSON.stringify(prep.screeningAnswers),
          new Date().toISOString(),
          jobId,
        );

        const settings = db.prepare('SELECT * FROM integration_settings WHERE id = 1').get() as Record<string, unknown>;
        await sendWhatsAppNotification({
          jobId,
          eventType: 'prep_completed',
          templateName: String(settings.whatsapp_template_prep || 'prarts_application_ready'),
          bodyParams: [String(row.title), String(row.company_name), prep.recommendedResume],
          messagePreview: `PRARTS AI Job Assistant: Application materials prepared for ${String(row.title)} at ${String(row.company_name)}. Review your cover letter and click Apply in your dashboard.`,
        });
      } catch (err) {
        prepError = err instanceof Error ? err.message : 'Application preparation failed';
      }
    } else if (!isGeminiConfigured()) {
      prepError = 'Approved! Add GEMINI_API_KEY in server secrets to auto-draft tailored cover letters and screening answers.';
    }

    const updatedJob = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId) as Record<string, unknown>;
    const updatedApp = db.prepare('SELECT * FROM applications WHERE job_id = ?').get(jobId) as Record<string, unknown>;
    res.json({
      job: serializeJob(updatedJob),
      application: serializeApplication(updatedApp),
      prepError,
    });
  });

  router.post('/jobs/:id/prepare', async (req: Request, res: Response) => {
    const jobId = Number(req.params.id);
    const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId) as Record<string, unknown> | undefined;
    if (!row) {
      res.status(404).json({ error: 'Job not found.' });
      return;
    }
    if (String(row.status) !== 'Approved' && String(row.status) !== 'Submitted' && String(row.status) !== 'Interview') {
      res.status(400).json({ error: 'Approval-only policy: please approve this job before generating application materials.' });
      return;
    }
    if (!isGeminiConfigured()) {
      res.status(503).json({
        error: 'GEMINI_API_KEY is not configured in server secrets. Set it to generate tailored cover letters and screening answers.',
      });
      return;
    }

    try {
      const customQuestions = Array.isArray(req.body?.questions) ? req.body.questions.map(String).filter(Boolean) : [];
      const profile = getProfile();
      const prep = await prepareApplicationWithGemini(
        {
          title: String(row.title),
          companyName: String(row.company_name),
          location: String(row.location || ''),
          workMode: String(row.work_mode || ''),
          salaryInfo: String(row.salary_info || ''),
          sourceName: String(row.source_name),
          descriptionText: String(row.description_text || ''),
        },
        profile,
        customQuestions,
      );

      db.prepare(`
        UPDATE applications
        SET resume_version = ?, recommended_rationale = ?, cover_letter = ?, screening_qa_json = ?, updated_at = ?
        WHERE job_id = ?
      `).run(
        prep.recommendedResume,
        prep.resumeRationale,
        prep.coverLetter,
        JSON.stringify(prep.screeningAnswers),
        new Date().toISOString(),
        jobId,
      );

      const settings = db.prepare('SELECT * FROM integration_settings WHERE id = 1').get() as Record<string, unknown>;
      await sendWhatsAppNotification({
        jobId,
        eventType: 'prep_completed',
        templateName: String(settings.whatsapp_template_prep || 'prarts_application_ready'),
        bodyParams: [String(row.title), String(row.company_name), prep.recommendedResume],
        messagePreview: `PRARTS AI Job Assistant: Application materials prepared for ${String(row.title)} at ${String(row.company_name)}. Review your cover letter and click Apply in your dashboard.`,
      });

      const updatedApp = db.prepare('SELECT * FROM applications WHERE job_id = ?').get(jobId) as Record<string, unknown>;
      res.json({ application: serializeApplication(updatedApp) });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : 'Application preparation failed.' });
    }
  });

  // ---- Applications Tracker ----
  router.get('/applications', (_req: Request, res: Response) => {
    const rows = db.prepare('SELECT * FROM applications ORDER BY updated_at DESC').all() as Array<Record<string, unknown>>;
    res.json({ applications: rows.map(serializeApplication) });
  });

  router.patch('/applications/:id', async (req: Request, res: Response) => {
    const appId = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM applications WHERE id = ?').get(appId) as Record<string, unknown> | undefined;
    if (!existing) {
      res.status(404).json({ error: 'Application record not found.' });
      return;
    }

    const b = req.body || {};
    const requestedStatus = b.status ? String(b.status) : String(existing.status);
    if (!(VALID_STATUSES as readonly string[]).includes(requestedStatus)) {
      res.status(400).json({ error: 'Invalid status.' });
      return;
    }
    if (requestedStatus === 'Submitted' && !existing.submitted_confirmed_at) {
      res.status(400).json({ error: 'Use the explicit Confirm Application Submitted action after submitting on the official portal.' });
      return;
    }

    const now = new Date().toISOString();
    const resumeVersion = b.resume_version !== undefined ? String(b.resume_version) : String(existing.resume_version);
    const coverLetter = b.cover_letter !== undefined ? String(b.cover_letter) : String(existing.cover_letter);
    const notes = b.notes !== undefined ? String(b.notes) : String(existing.notes);
    const screeningJson =
      Array.isArray(b.screening_qa)
        ? JSON.stringify(
            b.screening_qa.map((item: Record<string, unknown>) => ({
              question: String(item.question || ''),
              answer: String(item.answer || ''),
            })),
          )
        : String(existing.screening_qa_json || '[]');

    db.prepare(`
      UPDATE applications
      SET resume_version = ?, cover_letter = ?, screening_qa_json = ?, notes = ?, status = ?, updated_at = ?
      WHERE id = ?
    `).run(resumeVersion, coverLetter, screeningJson, notes, requestedStatus, now, appId);

    db.prepare('UPDATE jobs SET status = ?, updated_at = ? WHERE id = ?').run(requestedStatus, now, Number(existing.job_id));

    if (b.status && b.status !== existing.status && ['Interview', 'Rejected', 'Withdrawn'].includes(requestedStatus)) {
      const settings = db.prepare('SELECT * FROM integration_settings WHERE id = 1').get() as Record<string, unknown>;
      await sendWhatsAppNotification({
        jobId: Number(existing.job_id),
        eventType: 'status_update',
        templateName: String(settings.whatsapp_template_status || 'prarts_application_status'),
        bodyParams: [String(existing.job_title), String(existing.company_name), requestedStatus],
        messagePreview: `PRARTS AI Job Assistant: Application status updated to ${requestedStatus} for ${String(existing.job_title)} at ${String(existing.company_name)}.`,
      });
    }

    const updated = db.prepare('SELECT * FROM applications WHERE id = ?').get(appId) as Record<string, unknown>;
    res.json({ application: serializeApplication(updated) });
  });

  router.post('/applications/:id/confirm-submitted', async (req: Request, res: Response) => {
    const appId = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM applications WHERE id = ?').get(appId) as Record<string, unknown> | undefined;
    if (!existing) {
      res.status(404).json({ error: 'Application record not found.' });
      return;
    }
    if (!existing.approved_at && String(existing.status) !== 'Approved') {
      res.status(400).json({ error: 'Application must be approved before submission can be confirmed.' });
      return;
    }

    const now = new Date().toISOString();
    const appDate = typeof req.body?.applicationDate === 'string' && req.body.applicationDate.trim()
      ? req.body.applicationDate.trim()
      : now.slice(0, 10);

    db.prepare(`
      UPDATE applications
      SET status = 'Submitted', application_date = ?, submitted_confirmed_at = ?, updated_at = ?
      WHERE id = ?
    `).run(appDate, now, now, appId);

    db.prepare("UPDATE jobs SET status = 'Submitted', updated_at = ? WHERE id = ?").run(now, Number(existing.job_id));

    const settings = db.prepare('SELECT * FROM integration_settings WHERE id = 1').get() as Record<string, unknown>;
    const wa = await sendWhatsAppNotification({
      jobId: Number(existing.job_id),
      eventType: 'submitted_confirmed',
      templateName: String(settings.whatsapp_template_status || 'prarts_application_status'),
      bodyParams: [String(existing.job_title), String(existing.company_name), 'Submitted'],
      messagePreview: `PRARTS AI Job Assistant: Confirmed submission recorded for ${String(existing.job_title)} at ${String(existing.company_name)} on ${appDate}.`,
    });

    const updated = db.prepare('SELECT * FROM applications WHERE id = ?').get(appId) as Record<string, unknown>;
    res.json({ application: serializeApplication(updated), whatsappResult: wa });
  });

  // ---- Authorized Job Alert Email Ingestion ----
  router.post('/ingest/email-alert', async (req: Request, res: Response) => {
    const rawEmail = String(req.body?.rawEmail || '').trim();
    const platform = typeof req.body?.platform === 'string' ? req.body.platform.trim() : undefined;
    if (!rawEmail) {
      res.status(400).json({ error: 'Paste or supply alert email text containing job links.' });
      return;
    }
    const candidates = parseEmailAlertContent(rawEmail, platform);
    if (candidates.length === 0) {
      res.status(400).json({ error: 'No valid job URLs found in the pasted alert email content.' });
      return;
    }
    const insertedJobs: unknown[] = [];
    let duplicates = 0;
    let expired = 0;
    let aiNotice = '';
    for (const c of candidates) {
      try {
        await validateOutboundUrl(c.jobUrl);
      } catch {
        continue;
      }
      const outcome = await storeCandidateAndMatch(c, { runAiMatch: isGeminiConfigured() });
      if (outcome.outcome === 'inserted' && outcome.jobId) {
        const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(outcome.jobId) as Record<string, unknown>;
        insertedJobs.push(serializeJob(row));
        if (outcome.aiError) aiNotice = outcome.aiError;
      } else if (outcome.outcome === 'duplicate') {
        duplicates += 1;
      } else if (outcome.outcome === 'expired') {
        expired += 1;
      }
    }
    res.json({ parsed: candidates.length, inserted: insertedJobs.length, duplicates, expired, jobs: insertedJobs, aiNotice });
  });

  // ---- Discovery Sources ----
  router.get('/sources', (_req: Request, res: Response) => {
    const rows = db.prepare('SELECT * FROM discovery_sources ORDER BY id ASC').all() as Array<Record<string, unknown>>;
    res.json({
      sources: rows.map((r) => ({
        id: Number(r.id),
        name: String(r.name),
        source_type: String(r.source_type),
        source_platform: String(r.source_platform),
        endpoint_url: String(r.endpoint_url),
        enabled: Number(r.enabled) === 1,
        last_checked_at: String(r.last_checked_at || ''),
        last_status: String(r.last_status || ''),
        last_error: String(r.last_error || ''),
      })),
    });
  });

  router.post('/sources', async (req: Request, res: Response) => {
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
      const info = db
        .prepare(`
          INSERT INTO discovery_sources (name, source_type, source_platform, endpoint_url, config_json, enabled, created_at)
          VALUES (?, ?, ?, ?, '{}', 1, ?)
        `)
        .run(name.slice(0, 120), sourceType, sourcePlatform.slice(0, 80), endpointUrl, new Date().toISOString());
      const created = db.prepare('SELECT * FROM discovery_sources WHERE id = ?').get(Number(info.lastInsertRowid));
      res.status(201).json({ source: created });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to add source.' });
    }
  });

  router.patch('/sources/:id', (req: Request, res: Response) => {
    const id = Number(req.params.id);
    const enabled = req.body?.enabled ? 1 : 0;
    const upd = db.prepare('UPDATE discovery_sources SET enabled = ? WHERE id = ?').run(enabled, id);
    if (upd.changes === 0) {
      res.status(404).json({ error: 'Source not found.' });
      return;
    }
    res.json({ ok: true });
  });

  router.delete('/sources/:id', (req: Request, res: Response) => {
    const id = Number(req.params.id);
    db.prepare('DELETE FROM discovery_sources WHERE id = ?').run(id);
    res.json({ ok: true });
  });

  // ---- Scheduler ----
  router.post('/scheduler/run', async (_req: Request, res: Response) => {
    const result = await runDiscoveryAndMatchingCycle('manual');
    res.json(result);
  });

  // ---- Integration Settings & WhatsApp Testing ----
  router.get('/settings', (_req: Request, res: Response) => {
    const s = db.prepare('SELECT * FROM integration_settings WHERE id = 1').get() as Record<string, unknown>;
    const logs = db.prepare('SELECT * FROM notification_logs ORDER BY id DESC LIMIT 20').all();
    res.json({
      settings: {
        min_match_score_notify: Number(s.min_match_score_notify),
        whatsapp_opt_in: Number(s.whatsapp_opt_in) === 1,
        whatsapp_recipient_phone: String(s.whatsapp_recipient_phone || ''),
        whatsapp_template_new_match: String(s.whatsapp_template_new_match || ''),
        whatsapp_template_approval: String(s.whatsapp_template_approval || ''),
        whatsapp_template_prep: String(s.whatsapp_template_prep || ''),
        whatsapp_template_status: String(s.whatsapp_template_status || ''),
        whatsapp_template_lang: String(s.whatsapp_template_lang || 'en'),
        schedule_enabled: Number(s.schedule_enabled) === 1,
        schedule_interval_minutes: Number(s.schedule_interval_minutes || 60),
        last_scheduled_run_at: String(s.last_scheduled_run_at || ''),
      },
      envStatus: {
        geminiConfigured: isGeminiConfigured(),
        whatsapp: getWhatsAppEnvStatus(),
        emailWebhookConfigured: Boolean(process.env.JOB_ALERT_WEBHOOK_SECRET?.trim()),
        cronSecretConfigured: Boolean(process.env.SCHEDULER_CRON_SECRET?.trim()),
        envPasswordActive: Boolean(process.env.JOB_ASSISTANT_PASSWORD?.trim()),
      },
      notificationLogs: logs,
    });
  });

  router.put('/settings', (req: Request, res: Response) => {
    const b = req.body || {};
    const current = db.prepare('SELECT * FROM integration_settings WHERE id = 1').get() as Record<string, unknown>;
    const threshold = Math.max(0, Math.min(100, Math.round(Number(b.min_match_score_notify ?? current.min_match_score_notify))));
    const optIn = b.whatsapp_opt_in !== undefined ? (b.whatsapp_opt_in ? 1 : 0) : Number(current.whatsapp_opt_in);
    const phone =
      b.whatsapp_recipient_phone !== undefined
        ? normalizeWhatsAppNumber(String(b.whatsapp_recipient_phone))
        : String(current.whatsapp_recipient_phone || '');
    const interval = Math.max(15, Math.min(1440, Math.round(Number(b.schedule_interval_minutes ?? current.schedule_interval_minutes))));
    const scheduleEnabled = b.schedule_enabled !== undefined ? (b.schedule_enabled ? 1 : 0) : Number(current.schedule_enabled);

    db.prepare(`
      UPDATE integration_settings SET
        min_match_score_notify = ?,
        whatsapp_opt_in = ?,
        whatsapp_recipient_phone = ?,
        whatsapp_template_new_match = ?,
        whatsapp_template_approval = ?,
        whatsapp_template_prep = ?,
        whatsapp_template_status = ?,
        whatsapp_template_lang = ?,
        schedule_enabled = ?,
        schedule_interval_minutes = ?,
        updated_at = ?
      WHERE id = 1
    `).run(
      threshold,
      optIn,
      phone ? `+${phone}` : '',
      String(b.whatsapp_template_new_match ?? current.whatsapp_template_new_match).trim().slice(0, 120),
      String(b.whatsapp_template_approval ?? current.whatsapp_template_approval).trim().slice(0, 120),
      String(b.whatsapp_template_prep ?? current.whatsapp_template_prep).trim().slice(0, 120),
      String(b.whatsapp_template_status ?? current.whatsapp_template_status).trim().slice(0, 120),
      String(b.whatsapp_template_lang ?? current.whatsapp_template_lang).trim().slice(0, 16) || 'en',
      scheduleEnabled,
      interval,
      new Date().toISOString(),
    );

    refreshSchedulerTimer();
    res.json({ ok: true });
  });

  router.post('/notifications/test', async (_req: Request, res: Response) => {
    const settings = db.prepare('SELECT * FROM integration_settings WHERE id = 1').get() as Record<string, unknown>;
    const templateName = String(settings.whatsapp_template_new_match || 'prarts_new_job_match');
    const result = await sendWhatsAppNotification({
      eventType: 'test',
      templateName,
      bodyParams: ['Senior Graphic Designer (Connection Test)', 'PRARTS Test Verification', '92%'],
      messagePreview:
        'PRARTS AI Job Assistant: Test notification from your private job assistant dashboard.',
    });
    const statusCode = result.status === 'sent' ? 200 : result.status === 'failed' ? 502 : 400;
    res.status(statusCode).json(result);
  });

  return router;
}
