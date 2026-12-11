import { and, asc, eq, notInArray, sql } from 'drizzle-orm';
import { isGeminiConfigured } from './ai.ts';
import {
  db,
  DEFAULT_SCHEDULER_INTERVAL_MINUTES,
  discoverySources,
  ensureInitialized,
  integrationSettings,
  pool,
  recordAuditLog,
  schedulerLogs,
} from './db.ts';
import { fetchFromPermittedSource, storeCandidateAndMatch } from './discovery.ts';

let activeRunPromise: Promise<SchedulerRunResult> | null = null;
const ADVISORY_LOCK_ID = 95607;

export interface SchedulerRunResult {
  runType: 'manual' | 'scheduled' | 'cron';
  sourcesChecked: number;
  jobsFound: number;
  duplicatesSkipped: number;
  expiredSkipped: number;
  locationSkipped: number;
  matchesCreated: number;
  notificationsSent: number;
  status: 'completed' | 'partial_errors' | 'skipped_overlap';
  summary: string;
  errorDetail?: string;
  executedAt?: string;
  nextScheduledRunAt?: string;
}

export async function runDiscoveryAndMatchingCycle(
  runType: 'manual' | 'scheduled' | 'cron',
): Promise<SchedulerRunResult> {
  if (activeRunPromise) {
    return activeRunPromise;
  }

  const runPromise: Promise<SchedulerRunResult> = (async (): Promise<SchedulerRunResult> => {
    await ensureInitialized();
    const startedAt = new Date().toISOString();

    const settingsRows = await db
      .select()
      .from(integrationSettings)
      .where(eq(integrationSettings.id, 1))
      .limit(1);
    const intervalMinutes = Math.max(
      15,
      Math.min(1440, Number(settingsRows[0]?.scheduleIntervalMinutes ?? DEFAULT_SCHEDULER_INTERVAL_MINUTES)),
    );
    const nextRunAt = new Date(Date.now() + intervalMinutes * 60 * 1000).toISOString();

    // Acquire PostgreSQL session-level advisory lock to prevent overlapping executions across Cloud Run instances
    const lockClient = await pool.connect();
    let lockAcquired = false;
    try {
      const lockRes = await lockClient.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock($1) AS acquired',
        [ADVISORY_LOCK_ID],
      );
      lockAcquired = Boolean(lockRes.rows[0]?.acquired);

      if (!lockAcquired) {
        const skipSummary = 'Skipped overlapping scheduler run: another worker already holds the discovery lock.';
        await db.insert(schedulerLogs).values({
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

      const sources = await db
        .select()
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
        );

      let sourcesChecked = 0;
      let jobsFound = 0;
      let duplicatesSkipped = 0;
      let expiredSkipped = 0;
      let locationSkipped = 0;
      let matchesCreated = 0;
      let notificationsSent = 0;
      const errors: string[] = [];

      const aiReady = isGeminiConfigured();
      let aiBudgetRemaining = 8;

      for (const src of sources) {
        sourcesChecked += 1;
        const fetched = await fetchFromPermittedSource({
          id: src.id,
          name: src.name,
          sourceType: src.sourceType,
          endpointUrl: src.endpointUrl,
          configJson: src.configJson,
        });
        const checkedAt = new Date().toISOString();

        if (fetched.error) {
          errors.push(`${src.name}: ${fetched.error}`);
          await db
            .update(discoverySources)
            .set({
              lastCheckedAt: checkedAt,
              lastStatus: 'error',
              lastError: fetched.error,
            })
            .where(eq(discoverySources.id, src.id));
          continue;
        }

        await db
          .update(discoverySources)
          .set({
            lastCheckedAt: checkedAt,
            lastStatus: 'ok',
            lastError: '',
          })
          .where(eq(discoverySources.id, src.id));

        for (const candidate of fetched.candidates) {
          const shouldAnalyze = aiReady && aiBudgetRemaining > 0;
          const stored = await storeCandidateAndMatch(candidate, {
            runAiMatch: shouldAnalyze,
            actor: runType === 'manual' ? 'owner' : 'scheduler',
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
          if (shouldAnalyze && stored.matchScore !== null && stored.matchScore !== undefined) {
            aiBudgetRemaining -= 1;
            matchesCreated += 1;
          }
          if (stored.whatsappStatus === 'sent') {
            notificationsSent += 1;
          }
        }
      }

      const status: 'completed' | 'partial_errors' = errors.length > 0 ? 'partial_errors' : 'completed';
      const errorDetail = errors.join('; ');
      const summaryParts = [
        `Checked ${sourcesChecked} permitted source(s)`,
        `${jobsFound} new India-eligible job(s)`,
        `${duplicatesSkipped} duplicate(s) skipped`,
        locationSkipped > 0 ? `${locationSkipped} non-India skipped` : '',
        expiredSkipped > 0 ? `${expiredSkipped} expired skipped` : '',
        aiReady ? `${matchesCreated} AI match(es)` : 'AI matching skipped (JOB_ASSISTANT_GEMINI_KEY not set)',
        `${notificationsSent} WhatsApp notification(s) sent`,
        errors.length > 0 ? `Errors: ${errorDetail}` : '',
      ].filter(Boolean);

      const summary = summaryParts.join(' · ');

      await db.insert(schedulerLogs).values({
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

      await db
        .update(integrationSettings)
        .set({
          lastScheduledRunAt: startedAt,
          nextScheduledRunAt: nextRunAt,
          updatedAt: startedAt,
        })
        .where(eq(integrationSettings.id, 1));

      await recordAuditLog({
        eventType: 'discovery_cycle',
        actor: runType === 'manual' ? 'owner' : 'scheduler',
        summary,
        details: {
          runType,
          sourcesChecked,
          jobsFound,
          duplicatesSkipped,
          locationSkipped,
          expiredSkipped,
          matchesCreated,
          notificationsSent,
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
        notificationsSent,
        status,
        summary,
        errorDetail: errorDetail || undefined,
        executedAt: startedAt,
        nextScheduledRunAt: nextRunAt,
      };
    } finally {
      if (lockAcquired) {
        await lockClient.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_ID]).catch(() => {});
      }
      lockClient.release();
    }
  })().finally(() => {
    activeRunPromise = null;
  });

  activeRunPromise = runPromise;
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
