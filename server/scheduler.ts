import { isGeminiConfigured } from './ai.ts';
import { db } from './db.ts';
import { fetchFromPermittedSource, storeCandidateAndMatch } from './discovery.ts';
import { sendWhatsAppNotification } from './whatsapp.ts';

let activeRunPromise: Promise<SchedulerRunResult> | null = null;
let intervalHandle: ReturnType<typeof setInterval> | null = null;

export interface SchedulerRunResult {
  runType: 'manual' | 'scheduled' | 'cron';
  sourcesChecked: number;
  jobsFound: number;
  duplicatesSkipped: number;
  expiredSkipped: number;
  matchesCreated: number;
  notificationsSent: number;
  status: 'completed' | 'partial_errors';
  summary: string;
}

export async function runDiscoveryAndMatchingCycle(runType: 'manual' | 'scheduled' | 'cron'): Promise<SchedulerRunResult> {
  if (activeRunPromise) {
    return activeRunPromise;
  }

  const runPromise: Promise<SchedulerRunResult> = (async (): Promise<SchedulerRunResult> => {
    const startedAt = new Date().toISOString();
    const sources = db
      .prepare("SELECT * FROM discovery_sources WHERE enabled = 1 AND source_type NOT IN ('email_alert_webhook', 'manual_url')")
      .all() as Array<Record<string, unknown>>;

    const settings = db.prepare('SELECT * FROM integration_settings WHERE id = 1').get() as Record<string, unknown>;
    const notifyThreshold = Number(settings.min_match_score_notify ?? 80);
    const matchTemplate = String(settings.whatsapp_template_new_match || 'prarts_new_job_match');

    let sourcesChecked = 0;
    let jobsFound = 0;
    let duplicatesSkipped = 0;
    let expiredSkipped = 0;
    let matchesCreated = 0;
    let notificationsSent = 0;
    const errors: string[] = [];

    const aiReady = isGeminiConfigured();
    // Cap Gemini evaluations per single scheduled cycle to keep latency and quota predictable
    let aiBudgetRemaining = 8;

    for (const src of sources) {
      sourcesChecked += 1;
      const fetched = await fetchFromPermittedSource(src);
      const checkedAt = new Date().toISOString();

      if (fetched.error) {
        errors.push(`${String(src.name)}: ${fetched.error}`);
        db.prepare('UPDATE discovery_sources SET last_checked_at = ?, last_status = ?, last_error = ? WHERE id = ?').run(
          checkedAt,
          'error',
          fetched.error,
          Number(src.id),
        );
        continue;
      }

      db.prepare('UPDATE discovery_sources SET last_checked_at = ?, last_status = ?, last_error = ? WHERE id = ?').run(
        checkedAt,
        'ok',
        '',
        Number(src.id),
      );

      for (const candidate of fetched.candidates) {
        const shouldAnalyze = aiReady && aiBudgetRemaining > 0;
        const stored = await storeCandidateAndMatch(candidate, { runAiMatch: shouldAnalyze });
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
          if (stored.matchScore >= notifyThreshold && stored.jobId) {
            const preview = `PRARTS AI Job Assistant: New job match found. ${candidate.title}, ${candidate.companyName}, ${stored.matchScore}% match. Review and approve your application in your private dashboard.`;
            const wa = await sendWhatsAppNotification({
              jobId: stored.jobId,
              eventType: 'new_match',
              templateName: matchTemplate,
              bodyParams: [candidate.title, candidate.companyName, `${stored.matchScore}%`],
              messagePreview: preview,
            });
            if (wa.status === 'sent') notificationsSent += 1;
          }
        }
      }
    }

    const status: 'completed' | 'partial_errors' = errors.length > 0 ? 'partial_errors' : 'completed';
    const summaryParts = [
      `Checked ${sourcesChecked} permitted source(s)`,
      `${jobsFound} new job(s)`,
      `${duplicatesSkipped} duplicate(s) skipped`,
      expiredSkipped > 0 ? `${expiredSkipped} expired skipped` : '',
      aiReady ? `${matchesCreated} AI match(es)` : 'AI matching skipped (GEMINI_API_KEY not set)',
      `${notificationsSent} WhatsApp notification(s) sent`,
      errors.length > 0 ? `Errors: ${errors.join('; ')}` : '',
    ].filter(Boolean);

    const summary = summaryParts.join(' · ');
    db.prepare(`
      INSERT INTO scheduler_logs (run_type, sources_checked, jobs_found, duplicates_skipped, matches_created, notifications_sent, status, summary, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(runType, sourcesChecked, jobsFound, duplicatesSkipped, matchesCreated, notificationsSent, status, summary, startedAt);

    db.prepare('UPDATE integration_settings SET last_scheduled_run_at = ?, updated_at = ? WHERE id = 1').run(startedAt, startedAt);

    return {
      runType,
      sourcesChecked,
      jobsFound,
      duplicatesSkipped,
      expiredSkipped,
      matchesCreated,
      notificationsSent,
      status,
      summary,
    };
  })().finally(() => {
    activeRunPromise = null;
  });

  activeRunPromise = runPromise;
  return runPromise;
}

export function refreshSchedulerTimer(): void {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
  const settings = db.prepare('SELECT schedule_enabled, schedule_interval_minutes FROM integration_settings WHERE id = 1').get() as
    | { schedule_enabled: number; schedule_interval_minutes: number }
    | undefined;
  if (!settings || settings.schedule_enabled !== 1) {
    return;
  }
  const minutes = Math.max(15, Math.min(1440, Number(settings.schedule_interval_minutes) || 60));
  intervalHandle = setInterval(() => {
    runDiscoveryAndMatchingCycle('scheduled').catch((err) => {
      console.error('[job-assistant scheduler]', err);
    });
  }, minutes * 60 * 1000);
}
