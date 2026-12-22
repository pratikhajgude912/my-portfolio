import { and, asc, eq, isNull, notInArray, sql } from 'drizzle-orm';
import { isGeminiConfigured } from './ai.ts';
import { sanitizePoolError } from '../src/db/index.ts';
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
  acquireDbGeminiLease,
  canUseGeminiCall,
  createGeminiCallBudget,
  DEFAULT_GEMINI_LEASE_TTL_SECONDS,
  fetchFromPermittedSource,
  getActiveGeminiCooldown,
  isBacklogJobEligibleForAiScoring,
  isGeminiQuotaOrKeyError,
  recordGeminiQuotaCooldown,
  sanitizeAiErrorMessage,
  scoreSavedJobWithGemini,
  storeCandidateAndMatch,
  type EligibleBacklogJob,
  type GeminiCallBudget,
  type GeminiCooldownState,
  type GeminiExecutionLease,
} from './discovery.ts';

export { isGeminiQuotaOrKeyError };

let activeRunPromise: Promise<SchedulerRunResult> | null = null;
const ADVISORY_LOCK_ID = 95607;
export const MAX_AI_SCORED_JOBS_PER_RUN = 8;

export interface SchedulerCycleDeps {
  ensureInitialized: typeof ensureInitialized;
  isGeminiConfigured: typeof isGeminiConfigured;
  fetchFromPermittedSource: typeof fetchFromPermittedSource;
  storeCandidateAndMatch: typeof storeCandidateAndMatch;
  recordAuditLog: typeof recordAuditLog;
  checkGeminiCooldown: () => Promise<GeminiCooldownState>;
  persistGeminiCooldown: (
    errorMessage: string,
    opts?: { actor?: 'system' | 'owner' | 'webhook' | 'scheduler'; minutes?: number; expectedMaxEventId?: number },
  ) => Promise<GeminiCooldownState>;
  acquireGeminiLease: (opts: {
    actor: 'webhook' | 'owner' | 'scheduler' | 'system';
    ttlSeconds?: number;
  }) => Promise<GeminiExecutionLease>;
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
    options: { actor: 'owner' | 'scheduler'; notifyWhatsApp: boolean; aiBudget?: GeminiCallBudget },
  ) => Promise<{
    scored: boolean;
    matchScore: number | null;
    isRelevant: boolean | null;
    status: string;
    whatsappStatus?: string;
    aiError?: string;
    geminiCallsUsed?: number;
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
  checkGeminiCooldown: getActiveGeminiCooldown,
  persistGeminiCooldown: recordGeminiQuotaCooldown,
  acquireGeminiLease: acquireDbGeminiLease,
  acquireAdvisoryLock: async () => {
    const lockClient = await pool.connect();
    let lockAcquired = false;
    let shouldDestroy = false;
    const onClientError = (clientErr: unknown) => {
      shouldDestroy = true;
      console.warn('[db] Advisory lock client error; client will be discarded:', sanitizePoolError(clientErr));
    };
    lockClient.on('error', onClientError);
    try {
      const lockRes = await lockClient.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock($1) AS acquired',
        [ADVISORY_LOCK_ID],
      );
      lockAcquired = Boolean(lockRes.rows[0]?.acquired);
      return {
        acquired: lockAcquired,
        release: async () => {
          try {
            if (lockAcquired && !shouldDestroy) {
              await lockClient.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_ID]).catch((unlockErr) => {
                shouldDestroy = true;
                console.warn('[db] Advisory unlock failed; discarding client:', sanitizePoolError(unlockErr));
              });
            }
          } finally {
            lockClient.removeListener('error', onClientError);
            lockClient.release(shouldDestroy ? true : undefined);
          }
        },
      };
    } catch (err) {
      shouldDestroy = true;
      lockClient.removeListener('error', onClientError);
      lockClient.release(true);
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
        aiBudget: options.aiBudget,
      },
    );
    return {
      scored: res.scored,
      matchScore: res.matchScore,
      isRelevant: res.isRelevant,
      status: res.status,
      whatsappStatus: res.whatsappStatus,
      aiError: res.aiError,
      geminiCallsUsed: res.geminiCallsUsed,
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
  geminiCallsUsed?: number;
  cooldownActive?: boolean;
  cooldownPersisted?: boolean;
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

  const hasMockedScoring = Boolean(depsOverrides?.scoreBacklogJob || depsOverrides?.storeCandidateAndMatch);
  const d: SchedulerCycleDeps = {
    ...defaultDeps,
    ...(hasMockedScoring && !depsOverrides?.checkGeminiCooldown
      ? {
          checkGeminiCooldown: async () => ({
            active: false,
            cooldownUntilIso: '',
            remainingSeconds: 0,
            reason: '',
            latestEventId: 0,
          }),
        }
      : {}),
    ...(hasMockedScoring && !depsOverrides?.persistGeminiCooldown
      ? {
          persistGeminiCooldown: async (errorMessage) => ({
            active: true,
            cooldownUntilIso: '',
            remainingSeconds: 0,
            reason: sanitizeAiErrorMessage(errorMessage),
            persisted: false,
          }),
        }
      : {}),
    ...(hasMockedScoring && !depsOverrides?.acquireGeminiLease
      ? {
          acquireGeminiLease: async () => ({
            acquired: true,
            leaseId: 'mock-scheduler-lease',
            holder: 'scheduler',
            expiresAtIso: '',
            release: async () => {},
          }),
        }
      : {}),
    ...(depsOverrides || {}),
  };

  const runPromise: Promise<SchedulerRunResult> = (async (): Promise<SchedulerRunResult> => {
    await d.ensureInitialized();
    const startedAt = new Date().toISOString();

    const intervalMinutes = await d.getScheduleIntervalMinutes();
    const nextRunAt = new Date(Date.now() + intervalMinutes * 60 * 1000).toISOString();

    // Acquire PostgreSQL session-level advisory lock to prevent overlapping scheduler executions across Cloud Run instances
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
      const sharedBudget = createGeminiCallBudget(MAX_AI_SCORED_JOBS_PER_RUN);
      let aiQuotaExhausted = false;
      let aiQuotaMessage = '';
      let cooldownActive = false;
      let cooldownPersisted = false;
      let leaseBlocked = false;
      let baselineCooldownEventId: number | undefined;
      const actor: 'owner' | 'scheduler' = runType === 'manual' ? 'owner' : 'scheduler';

      if (aiReady) {
        const cooldown = await d.checkGeminiCooldown();
        baselineCooldownEventId = cooldown.latestEventId;
        if (cooldown.active) {
          cooldownActive = true;
          cooldownPersisted = true;
          aiQuotaExhausted = true;
          sharedBudget.quotaExhausted = true;
          sharedBudget.cooldownTriggered = true;
          aiQuotaMessage = sanitizeAiErrorMessage(
            `Gemini quota cooldown active until ${cooldown.cooldownUntilIso}; eligible jobs saved as New for automatic backlog scoring.`,
          );
          sharedBudget.quotaErrorMessage = aiQuotaMessage;
        }
      }

      const handleSchedulerQuotaError = async (rawError: string): Promise<void> => {
        const sanitized = sanitizeAiErrorMessage(rawError) || 'Gemini quota or key error';
        aiQuotaExhausted = true;
        sharedBudget.quotaExhausted = true;
        sharedBudget.quotaErrorMessage = sanitized;
        aiQuotaMessage = sanitized;
        if (!sharedBudget.cooldownTriggered) {
          sharedBudget.cooldownTriggered = true;
          const persisted = await d.persistGeminiCooldown(sanitized, {
            actor,
            expectedMaxEventId: baselineCooldownEventId,
          });
          cooldownActive = Boolean(persisted.active);
          cooldownPersisted = Boolean(persisted.persisted ?? persisted.active);
          if (!cooldownPersisted && persisted.reason) {
            aiQuotaMessage = persisted.reason;
          }
        }
      };

      let geminiLease: GeminiExecutionLease | null = null;
      if (aiReady && !aiQuotaExhausted) {
        geminiLease = await d.acquireGeminiLease({
          actor,
          ttlSeconds: DEFAULT_GEMINI_LEASE_TTL_SECONDS,
        });
        if (!geminiLease.acquired) {
          leaseBlocked = true;
          aiQuotaExhausted = true;
          sharedBudget.quotaExhausted = true;
          aiQuotaMessage = sanitizeAiErrorMessage(
            geminiLease.error
              ? `Unable to verify cross-request AI lock (${geminiLease.error}); eligible jobs saved as New for automatic backlog scoring.`
              : `Another Gemini AI scoring run (${geminiLease.holder}) is currently active; eligible jobs saved as New for automatic backlog scoring.`,
          );
          sharedBudget.quotaErrorMessage = aiQuotaMessage;
        }
      }

      try {
        // Process older eligible unscored India backlog jobs first within the shared 8-call Gemini budget
        if (aiReady && !aiQuotaExhausted && canUseGeminiCall(sharedBudget)) {
          const backlogCandidates = await d.getUnscoredIndiaBacklogJobs(50);
          for (const backlogJob of backlogCandidates) {
            if (aiQuotaExhausted || !canUseGeminiCall(sharedBudget)) {
              break;
            }
            const eligibility = isBacklogJobEligibleForAiScoring(backlogJob);
            if (!eligibility.eligible) {
              continue;
            }

            const budgetUsedBefore = sharedBudget.usedCalls;
            const scoredBacklog = await d.scoreBacklogJob(backlogJob, {
              actor,
              notifyWhatsApp: true,
              aiBudget: sharedBudget,
            });
            const sanitizedBacklogErr = sanitizeAiErrorMessage(scoredBacklog.aiError);
            const unconfigured = Boolean(sanitizedBacklogErr) && /not configured/i.test(sanitizedBacklogErr);
            if (sharedBudget.usedCalls === budgetUsedBefore && !unconfigured) {
              const reportedCalls = Math.max(0, Number(scoredBacklog.geminiCallsUsed ?? 1));
              const allowed = Math.min(reportedCalls, Math.max(0, sharedBudget.maxCalls - sharedBudget.usedCalls));
              sharedBudget.usedCalls += allowed;
            }

            if (scoredBacklog.scored && scoredBacklog.matchScore !== null && scoredBacklog.matchScore !== undefined) {
              matchesCreated += 1;
              backlogMatchesCreated += 1;
            }
            if (sanitizedBacklogErr && isGeminiQuotaOrKeyError(sanitizedBacklogErr)) {
              await handleSchedulerQuotaError(sanitizedBacklogErr);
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
            const shouldAnalyze = aiReady && !aiQuotaExhausted && canUseGeminiCall(sharedBudget);
            const budgetUsedBefore = sharedBudget.usedCalls;
            const stored = await d.storeCandidateAndMatch(candidate, {
              runAiMatch: shouldAnalyze,
              actor,
              notifyWhatsApp: true,
              aiBudget: sharedBudget,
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
              const sanitizedStoredErr = sanitizeAiErrorMessage(stored.aiError);
              const unconfigured = Boolean(sanitizedStoredErr) && /not configured/i.test(sanitizedStoredErr);
              if (sharedBudget.usedCalls === budgetUsedBefore && !unconfigured) {
                const reportedCalls = Math.max(0, Number(stored.geminiCallsUsed ?? 1));
                const allowed = Math.min(reportedCalls, Math.max(0, sharedBudget.maxCalls - sharedBudget.usedCalls));
                sharedBudget.usedCalls += allowed;
              }
              if (stored.matchScore !== null && stored.matchScore !== undefined) {
                matchesCreated += 1;
              }
              if (sanitizedStoredErr && isGeminiQuotaOrKeyError(sanitizedStoredErr)) {
                await handleSchedulerQuotaError(sanitizedStoredErr);
              }
            }
            if (stored.whatsappStatus === 'sent') {
              notificationsSent += 1;
            }
          }
        }
      } finally {
        if (geminiLease?.acquired) {
          await geminiLease.release();
        }
      }

      const status: 'completed' | 'partial_errors' = errors.length > 0 ? 'partial_errors' : 'completed';
      const errorDetail = [errors.join('; '), aiQuotaMessage ? `AI Quota: ${aiQuotaMessage}` : '']
        .filter(Boolean)
        .join(' | ');
      const aiPauseReason = leaseBlocked ? 'active AI run lock' : 'Gemini quota';
      const aiSummaryPart = !aiReady
        ? 'AI matching skipped (JOB_ASSISTANT_GEMINI_KEY not set)'
        : aiQuotaExhausted
          ? backlogMatchesCreated > 0
            ? `${matchesCreated} AI match(es) (${backlogMatchesCreated} from backlog); AI matching paused due to ${aiPauseReason} (eligible jobs saved as New)`
            : `${matchesCreated} AI match(es); AI matching paused due to ${aiPauseReason} (eligible jobs saved as New)`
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
          geminiCallsUsed: sharedBudget.usedCalls,
          notificationsSent,
          aiQuotaExhausted,
          cooldownActive,
          cooldownPersisted,
          leaseBlocked,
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
        geminiCallsUsed: sharedBudget.usedCalls,
        cooldownActive,
        cooldownPersisted,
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
