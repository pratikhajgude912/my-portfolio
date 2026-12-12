import { and, asc, eq, isNull, notInArray, sql } from 'drizzle-orm';
import { isGeminiConfigured } from './ai.ts';
import {
  db,
  DEFAULT_SCHEDULER_INTERVAL_MINUTES,
  discoverySources,
  ensureInitialized,
  integrationSettings,
  jobs,
  pool,
  recordAuditLog,
  schedulerLogs,
} from './db.ts';
import {
  fetchFromPermittedSource,
  isBacklogJobEligibleForAiScoring,
  scoreSavedJobWithGemini,
  storeCandidateAndMatch,
  type EligibleBacklogJob,
} from './discovery.ts';

let activeRunPromise: Promise<SchedulerRunResult> | null = null;
const ADVISORY_LOCK_ID = 95607;
export const MAX_AI_SCORED_JOBS_PER_RUN = 8;

export function isGeminiQuotaOrKeyError(message: string | undefined): boolean {
  const msg = (message || '').trim();
  if (!msg) return false;
  return /\b(429|resource_exhausted|quota|rate[- ]?limit|too many requests|api[_ ]?key|permission_denied|unauthenticated|job_assistant_gemini_key)\b/i.test(
    msg,
  );
}

export interface SchedulerCycleDeps {
  ensureInitialized: typeof ensureInitialized;
  isGeminiConfigured: typeof isGeminiConfigured;
  fetchFromPermittedSource: typeof fetchFromPermittedSource;
  storeCandidateAndMatch: typeof storeCandidateAndMatch;
  recordAuditLog: typeof recordAuditLog;
  acquireAdvisoryLock: () => Promise<{ acquired: boolean; release: () => Promise<void> }>;
  getScheduleIntervalMinutes: () => Promise<number>;
  getEnabledSources: () => Promise<
    Array<{
      id: number;
      name: string;
      sourceType: string;
      endpointUrl: string;
      configJson: string;
    }>
  >;
  markSourceChecked: (id: number, checkedAt: string, status: 'ok' | 'error', lastError: string) => Promise<void>;
  getUnscoredIndiaBacklogJobs: (limit: number) => Promise<EligibleBacklogJob[]>;
  scoreBacklogJob: (
    job: EligibleBacklogJob,
    options: { actor: 'owner' | 'scheduler'; notifyWhatsApp: boolean },
  ) => Promise<{
    scored: boolean;
    matchScore: number | null;
    isRelevant: boolean | null;
    status: string;
    whatsappStatus?: string;
    aiError?: string;
  }>;
  insertSchedulerLog: (values: typeof schedulerLogs.$inferInsert) => Promise<void>;
  updateIntegrationRunTimestamps: (startedAt: string, nextRunAt: string) => Promise<void>;
}

const defaultDeps: SchedulerCycleDeps = {
  ensureInitialized,
  isGeminiConfigured,
  fetchFromPermittedSource,
  storeCandidateAndMatch,
  recordAuditLog,
  acquireAdvisoryLock: async () => {
    const lockClient = await pool.connect();
    let lockAcquired = false;
    try {
      const lockRes = await lockClient.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock($1) AS acquired',
        [ADVISORY_LOCK_ID],
      );
      lockAcquired = Boolean(lockRes.rows[0]?.acquired);
      return {
        acquired: lockAcquired,
        release: async () => {
          if (lockAcquired) {
            await lockClient.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_ID]).catch(() => {});
          }
          lockClient.release();
        },
      };
    } catch (err) {
      lockClient.release();
      throw err;
    }
  },
  getScheduleIntervalMinutes: async () => {
    const settingsRows = await db
      .select()
      .from(integrationSettings)
      .where(eq(integrationSettings.id, 1))
      .limit(1);
    return Math.max(
      15,
      Math.min(1440, Number(settingsRows[0]?.scheduleIntervalMinutes ?? DEFAULT_SCHEDULER_INTERVAL_MINUTES)),
    );
  },
  getEnabledSources: async () =>
    db
      .select({
        id: discoverySources.id,
        name: discoverySources.name,
        sourceType: discoverySources.sourceType,
        endpointUrl: discoverySources.endpointUrl,
        configJson: discoverySources.configJson,
      })
      .from(discoverySources)
      .where(
        and(
          eq(discoverySources.enabled, 1),
          notInArray(discoverySources.sourceType, ['email_alert_webhook', 'manual_url']),
        ),
      )
      .orderBy(
        sql`CASE ${discoverySources.sourceType}
          WHEN 'greenhouse_api' THEN 1
          WHEN 'lever_api' THEN 2
          WHEN 'career_page_feed' THEN 3
          WHEN 'rss_atom' THEN 4
          ELSE 5
        END ASC`,
        asc(discoverySources.id),
      ),
  markSourceChecked: async (id, checkedAt, status, lastError) => {
    await db
      .update(discoverySources)
      .set({
        lastCheckedAt: checkedAt,
        lastStatus: status,
        lastError,
      })
      .where(eq(discoverySources.id, id));
  },
  getUnscoredIndiaBacklogJobs: async (limit) =>
    db
      .select({
        id: jobs.id,
        title: jobs.title,
        companyName: jobs.companyName,
        jobUrl: jobs.jobUrl,
        location: jobs.location,
        workMode: jobs.workMode,
        salaryInfo: jobs.salaryInfo,
        experienceRequired: jobs.experienceRequired,
        sourceName: jobs.sourceName,
        descriptionText: jobs.descriptionText,
        regionBucket: jobs.regionBucket,
        expiresAt: jobs.expiresAt,
        isExpired: jobs.isExpired,
        status: jobs.status,
        matchScore: jobs.matchScore,
        createdAt: jobs.createdAt,
      })
      .from(jobs)
      .where(
        and(
          eq(jobs.status, 'New'),
          isNull(jobs.matchScore),
          eq(jobs.regionBucket, 'India'),
          eq(jobs.isExpired, 0),
        ),
      )
      .orderBy(asc(jobs.createdAt), asc(jobs.id))
      .limit(limit),
  scoreBacklogJob: async (job, options) => {
    const res = await scoreSavedJobWithGemini(
      {
        id: job.id,
        title: job.title,
        companyName: job.companyName,
        location: job.location,
        workMode: job.workMode,
        salaryInfo: job.salaryInfo,
        experienceRequired: job.experienceRequired,
        sourceName: job.sourceName,
        descriptionText: job.descriptionText,
        initialRegionBucket: 'India',
      },
      {
        actor: options.actor,
        notifyWhatsApp: options.notifyWhatsApp,
        auditPrefix: 'AI scored backlog job',
        requireUnscoredNew: true,
      },
    );
    return {
      scored: res.scored,
      matchScore: res.matchScore,
      isRelevant: res.isRelevant,
      status: res.status,
      whatsappStatus: res.whatsappStatus,
      aiError: res.aiError,
    };
  },
  insertSchedulerLog: async (values) => {
    await db.insert(schedulerLogs).values(values);
  },
  updateIntegrationRunTimestamps: async (startedAt, nextRunAt) => {
    await db
      .update(integrationSettings)
      .set({
        lastScheduledRunAt: startedAt,
        nextScheduledRunAt: nextRunAt,
        updatedAt: startedAt,
      })
      .where(eq(integrationSettings.id, 1));
  },
};

export interface SchedulerRunResult {
  runType: 'manual' | 'scheduled' | 'cron';
  sourcesChecked: number;
  jobsFound: number;
  duplicatesSkipped: number;
  expiredSkipped: number;
  locationSkipped: number;
  matchesCreated: number;
  backlogMatchesCreated?: number;
  notificationsSent: number;
  status: 'completed' | 'partial_errors' | 'skipped_overlap';
  summary: string;
  errorDetail?: string;
  executedAt?: string;
  nextScheduledRunAt?: string;
}

export async function runDiscoveryAndMatchingCycle(
  runType: 'manual' | 'scheduled' | 'cron',
  depsOverrides?: Partial<SchedulerCycleDeps>,
): Promise<SchedulerRunResult> {
  if (!depsOverrides && activeRunPromise) {
    return activeRunPromise;
  }

  const d: SchedulerCycleDeps = { ...defaultDeps, ...(depsOverrides || {}) };

  const runPromise: Promise<SchedulerRunResult> = (async (): Promise<SchedulerRunResult> => {
    await d.ensureInitialized();
    const startedAt = new Date().toISOString();

    const intervalMinutes = await d.getScheduleIntervalMinutes();
    const nextRunAt = new Date(Date.now() + intervalMinutes * 60 * 1000).toISOString();

    // Acquire PostgreSQL session-level advisory lock to prevent overlapping executions across Cloud Run instances
    const lock = await d.acquireAdvisoryLock();
    try {
      if (!lock.acquired) {
        const skipSummary = 'Skipped overlapping scheduler run: another worker already holds the discovery lock.';
        await d.insertSchedulerLog({
          runType,
          sourcesChecked: 0,
          jobsFound: 0,
          duplicatesSkipped: 0,
          matchesCreated: 0,
          notificationsSent: 0,
          status: 'skipped_overlap',
          summary: skipSummary,
          errorDetail: 'Advisory lock already held by active worker.',
          nextRunAt,
          createdAt: startedAt,
        });
        return {
          runType,
          sourcesChecked: 0,
          jobsFound: 0,
          duplicatesSkipped: 0,
          expiredSkipped: 0,
          locationSkipped: 0,
          matchesCreated: 0,
          notificationsSent: 0,
          status: 'skipped_overlap',
          summary: skipSummary,
          executedAt: startedAt,
          nextScheduledRunAt: nextRunAt,
        };
      }

      const sources = await d.getEnabledSources();

      let sourcesChecked = 0;
      let jobsFound = 0;
      let duplicatesSkipped = 0;
      let expiredSkipped = 0;
      let locationSkipped = 0;
      let matchesCreated = 0;
      let backlogMatchesCreated = 0;
      let notificationsSent = 0;
      const errors: string[] = [];

      const aiReady = d.isGeminiConfigured();
      let aiBudgetRemaining = MAX_AI_SCORED_JOBS_PER_RUN;
      let aiQuotaExhausted = false;
      let aiQuotaMessage = '';
      const actor: 'owner' | 'scheduler' = runType === 'manual' ? 'owner' : 'scheduler';

      // Process older eligible unscored India backlog jobs first within the shared 8-job AI budget
      if (aiReady && !aiQuotaExhausted && aiBudgetRemaining > 0) {
        const backlogCandidates = await d.getUnscoredIndiaBacklogJobs(50);
        for (const backlogJob of backlogCandidates) {
          if (aiQuotaExhausted || aiBudgetRemaining <= 0) {
            break;
          }
          const eligibility = isBacklogJobEligibleForAiScoring(backlogJob);
          if (!eligibility.eligible) {
            continue;
          }

          aiBudgetRemaining -= 1;
          const scoredBacklog = await d.scoreBacklogJob(backlogJob, {
            actor,
            notifyWhatsApp: true,
          });

          if (scoredBacklog.scored && scoredBacklog.matchScore !== null && scoredBacklog.matchScore !== undefined) {
            matchesCreated += 1;
            backlogMatchesCreated += 1;
          }
          if (scoredBacklog.aiError && isGeminiQuotaOrKeyError(scoredBacklog.aiError)) {
            aiQuotaExhausted = true;
            aiQuotaMessage = scoredBacklog.aiError;
            break;
          }
          if (scoredBacklog.whatsappStatus === 'sent') {
            notificationsSent += 1;
          }
        }
      }

      for (const src of sources) {
        sourcesChecked += 1;
        const fetched = await d.fetchFromPermittedSource({
          id: src.id,
          name: src.name,
          sourceType: src.sourceType,
          endpointUrl: src.endpointUrl,
          configJson: src.configJson,
        });
        const checkedAt = new Date().toISOString();

        if (fetched.error) {
          errors.push(`${src.name}: ${fetched.error}`);
          await d.markSourceChecked(src.id, checkedAt, 'error', fetched.error);
          continue;
        }

        await d.markSourceChecked(src.id, checkedAt, 'ok', '');

        for (const candidate of fetched.candidates) {
          const shouldAnalyze = aiReady && !aiQuotaExhausted && aiBudgetRemaining > 0;
          const stored = await d.storeCandidateAndMatch(candidate, {
            runAiMatch: shouldAnalyze,
            actor,
            notifyWhatsApp: true,
          });
          if (stored.outcome === 'location_excluded') {
            locationSkipped += 1;
            continue;
          }
          if (stored.outcome === 'duplicate') {
            duplicatesSkipped += 1;
            continue;
          }
          if (stored.outcome === 'expired') {
            expiredSkipped += 1;
            continue;
          }
          jobsFound += 1;
          if (shouldAnalyze) {
            aiBudgetRemaining -= 1;
            if (stored.matchScore !== null && stored.matchScore !== undefined) {
              matchesCreated += 1;
            }
            if (stored.aiError && isGeminiQuotaOrKeyError(stored.aiError)) {
              aiQuotaExhausted = true;
              aiQuotaMessage = stored.aiError;
            }
          }
          if (stored.whatsappStatus === 'sent') {
            notificationsSent += 1;
          }
        }
      }

      const status: 'completed' | 'partial_errors' = errors.length > 0 ? 'partial_errors' : 'completed';
      const errorDetail = [errors.join('; '), aiQuotaMessage ? `AI Quota: ${aiQuotaMessage}` : '']
        .filter(Boolean)
        .join(' | ');
      const aiSummaryPart = !aiReady
        ? 'AI matching skipped (JOB_ASSISTANT_GEMINI_KEY not set)'
        : aiQuotaExhausted
          ? backlogMatchesCreated > 0
            ? `${matchesCreated} AI match(es) (${backlogMatchesCreated} from backlog); AI matching paused due to Gemini quota (eligible jobs saved as New)`
            : `${matchesCreated} AI match(es); AI matching paused due to Gemini quota (eligible jobs saved as New)`
          : backlogMatchesCreated > 0
            ? `${matchesCreated} AI match(es) (${backlogMatchesCreated} from backlog)`
            : `${matchesCreated} AI match(es)`;
      const summaryParts = [
        `Checked ${sourcesChecked} permitted source(s)`,
        `${jobsFound} new India-eligible job(s)`,
        `${duplicatesSkipped} duplicate(s) skipped`,
        locationSkipped > 0 ? `${locationSkipped} non-India skipped` : '',
        expiredSkipped > 0 ? `${expiredSkipped} expired skipped` : '',
        aiSummaryPart,
        `${notificationsSent} WhatsApp notification(s) sent`,
        errors.length > 0 ? `Errors: ${errors.join('; ')}` : '',
      ].filter(Boolean);

      const summary = summaryParts.join(' · ');

      await d.insertSchedulerLog({
        runType,
        sourcesChecked,
        jobsFound,
        duplicatesSkipped,
        matchesCreated,
        notificationsSent,
        status,
        summary,
        errorDetail,
        nextRunAt,
        createdAt: startedAt,
      });

      await d.updateIntegrationRunTimestamps(startedAt, nextRunAt);

      await d.recordAuditLog({
        eventType: 'discovery_cycle',
        actor,
        summary,
        details: {
          runType,
          sourcesChecked,
          jobsFound,
          duplicatesSkipped,
          locationSkipped,
          expiredSkipped,
          matchesCreated,
          backlogMatchesCreated,
          notificationsSent,
          aiQuotaExhausted,
          status,
          nextRunAt,
          errorDetail: errorDetail || null,
        },
      });

      return {
        runType,
        sourcesChecked,
        jobsFound,
        duplicatesSkipped,
        expiredSkipped,
        locationSkipped,
        matchesCreated,
        backlogMatchesCreated,
        notificationsSent,
        status,
        summary,
        errorDetail: errorDetail || undefined,
        executedAt: startedAt,
        nextScheduledRunAt: nextRunAt,
      };
    } finally {
      await lock.release();
    }
  })().finally(() => {
    if (!depsOverrides) {
      activeRunPromise = null;
    }
  });

  if (!depsOverrides) {
    activeRunPromise = runPromise;
  }
  return runPromise;
}

export async function updateSchedulerNextRunMetadata(intervalMinutes: number): Promise<string> {
  await ensureInitialized();
  const rows = await db
    .select({ lastScheduledRunAt: integrationSettings.lastScheduledRunAt })
    .from(integrationSettings)
    .where(eq(integrationSettings.id, 1))
    .limit(1);
  const lastRun = rows[0]?.lastScheduledRunAt || '';
  const baseTs = lastRun ? Date.parse(lastRun) : Date.now();
  const nextRunIso = new Date((Number.isNaN(baseTs) ? Date.now() : baseTs) + intervalMinutes * 60 * 1000).toISOString();
  await db
    .update(integrationSettings)
    .set({ nextScheduledRunAt: nextRunIso, updatedAt: new Date().toISOString() })
    .where(eq(integrationSettings.id, 1));
  return nextRunIso;
}
