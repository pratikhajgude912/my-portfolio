import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { count, eq } from 'drizzle-orm';
import { db } from '../src/db/index.ts';
import {
  applications,
  auditLogs,
  authConfig,
  discoverySources,
  integrationSettings,
  jobs,
  notificationLogs,
  profile,
  schedulerLogs,
} from '../src/db/schema.ts';

type PgExecutor = Pick<typeof db, 'select' | 'insert' | 'update'>;

export interface MigrationReport {
  sqlitePath: string;
  sqliteFound: boolean;
  alreadyMigrated: boolean;
  migratedCounts: {
    authConfig: number;
    profileUpdated: boolean;
    settingsUpdated: boolean;
    sourcesInserted: number;
    jobsInserted: number;
    applicationsInserted: number;
    auditLogsInserted: number;
    notificationLogsInserted: number;
    schedulerLogsInserted: number;
  };
}

export function getSqliteSourcePath(): string {
  return process.env['JOB_ASSISTANT_DB_PATH']
    ? path.resolve(process.env['JOB_ASSISTANT_DB_PATH'])
    : path.resolve(process.cwd(), 'data', 'job-assistant.db');
}

export async function importFromSqliteIfPresent(
  executor: PgExecutor,
  forceLogsIfEmpty = false,
): Promise<MigrationReport> {
  const sqlitePath = getSqliteSourcePath();
  const report: MigrationReport = {
    sqlitePath,
    sqliteFound: false,
    alreadyMigrated: false,
    migratedCounts: {
      authConfig: 0,
      profileUpdated: false,
      settingsUpdated: false,
      sourcesInserted: 0,
      jobsInserted: 0,
      applicationsInserted: 0,
      auditLogsInserted: 0,
      notificationLogsInserted: 0,
      schedulerLogsInserted: 0,
    },
  };

  if (!fs.existsSync(sqlitePath)) {
    return report;
  }
  report.sqliteFound = true;

  const existingMarker = await executor
    .select({ id: auditLogs.id })
    .from(auditLogs)
    .where(eq(auditLogs.eventType, 'sqlite_migration_completed'))
    .limit(1);

  if (existingMarker.length > 0 && !forceLogsIfEmpty) {
    report.alreadyMigrated = true;
    return report;
  }

  // Open SQLite strictly read-only — NEVER delete, overwrite, or modify data/job-assistant.db
  const sqlite = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const safeAll = (sql: string): Array<Record<string, unknown>> => {
      try {
        return sqlite.prepare(sql).all() as Array<Record<string, unknown>>;
      } catch {
        return [];
      }
    };

    const safeGet = (sql: string): Record<string, unknown> | undefined => {
      try {
        return sqlite.prepare(sql).get() as Record<string, unknown> | undefined;
      } catch {
        return undefined;
      }
    };

    // 1. Preserve auth_config if present
    const sqliteAuth = safeGet('SELECT * FROM auth_config WHERE id = 1');
    if (sqliteAuth && sqliteAuth.password_hash) {
      const inserted = await executor
        .insert(authConfig)
        .values({
          id: 1,
          passwordHash: String(sqliteAuth.password_hash),
          updatedAt: String(sqliteAuth.updated_at || new Date().toISOString()),
        })
        .onConflictDoNothing()
        .returning({ id: authConfig.id });
      report.migratedCounts.authConfig = inserted.length;
    }

    // 2. Preserve SQLite profile if newer than or missing in PostgreSQL
    const sqliteProfile = safeGet('SELECT * FROM profile WHERE id = 1');
    if (sqliteProfile) {
      const pgProfileRows = await executor
        .select({ updatedAt: profile.updatedAt })
        .from(profile)
        .where(eq(profile.id, 1))
        .limit(1);
      const pgUpdated = pgProfileRows[0]?.updatedAt || '';
      const sqliteUpdated = String(sqliteProfile.updated_at || '');
      if (pgProfileRows.length === 0 || (sqliteUpdated && (!pgUpdated || sqliteUpdated > pgUpdated))) {
        await executor
          .insert(profile)
          .values({
            id: 1,
            fullName: String(sqliteProfile.full_name || 'Pratik Hajgude'),
            headline: String(sqliteProfile.headline || ''),
            email: String(sqliteProfile.email || ''),
            phone: String(sqliteProfile.phone || ''),
            location: String(sqliteProfile.location || ''),
            portfolioUrl: String(sqliteProfile.portfolio_url || ''),
            linkedinUrl: String(sqliteProfile.linkedin_url || ''),
            behanceUrl: String(sqliteProfile.behance_url || ''),
            yearsExperience: Number(sqliteProfile.years_experience ?? 8),
            targetRolesJson: String(sqliteProfile.target_roles_json || '[]'),
            skillsJson: String(sqliteProfile.skills_json || '[]'),
            toolsJson: String(sqliteProfile.tools_json || '[]'),
            preferredLocationsJson: String(sqliteProfile.preferred_locations_json || '[]'),
            workModesJson: String(sqliteProfile.work_modes_json || '[]'),
            salaryExpectation: String(sqliteProfile.salary_expectation || ''),
            resumeVersionsJson: String(sqliteProfile.resume_versions_json || '[]'),
            experienceSummary: String(sqliteProfile.experience_summary || ''),
            educationSummary: String(sqliteProfile.education_summary || ''),
            updatedAt: sqliteUpdated || new Date().toISOString(),
          })
          .onConflictDoUpdate({
            target: profile.id,
            set: {
              fullName: String(sqliteProfile.full_name || 'Pratik Hajgude'),
              headline: String(sqliteProfile.headline || ''),
              email: String(sqliteProfile.email || ''),
              phone: String(sqliteProfile.phone || ''),
              location: String(sqliteProfile.location || ''),
              portfolioUrl: String(sqliteProfile.portfolio_url || ''),
              linkedinUrl: String(sqliteProfile.linkedin_url || ''),
              behanceUrl: String(sqliteProfile.behance_url || ''),
              yearsExperience: Number(sqliteProfile.years_experience ?? 8),
              targetRolesJson: String(sqliteProfile.target_roles_json || '[]'),
              skillsJson: String(sqliteProfile.skills_json || '[]'),
              toolsJson: String(sqliteProfile.tools_json || '[]'),
              preferredLocationsJson: String(sqliteProfile.preferred_locations_json || '[]'),
              workModesJson: String(sqliteProfile.work_modes_json || '[]'),
              salaryExpectation: String(sqliteProfile.salary_expectation || ''),
              resumeVersionsJson: String(sqliteProfile.resume_versions_json || '[]'),
              experienceSummary: String(sqliteProfile.experience_summary || ''),
              educationSummary: String(sqliteProfile.education_summary || ''),
              updatedAt: sqliteUpdated || new Date().toISOString(),
            },
          });
        report.migratedCounts.profileUpdated = true;
      }
    }

    // 3. Preserve SQLite integration_settings if newer
    const sqliteSettings = safeGet('SELECT * FROM integration_settings WHERE id = 1');
    if (sqliteSettings) {
      const pgSettingsRows = await executor
        .select({ updatedAt: integrationSettings.updatedAt, lastScheduledRunAt: integrationSettings.lastScheduledRunAt, whatsappRecipientPhone: integrationSettings.whatsappRecipientPhone })
        .from(integrationSettings)
        .where(eq(integrationSettings.id, 1))
        .limit(1);
      const pgUpdated = pgSettingsRows[0]?.updatedAt || '';
      const recipientPhone = String(sqliteSettings.whatsapp_recipient_phone || pgSettingsRows[0]?.whatsappRecipientPhone || '');
      const sqliteUpdated = String(sqliteSettings.updated_at || '');
      if (
        pgSettingsRows.length === 0 ||
        (sqliteUpdated && (!pgUpdated || sqliteUpdated > pgUpdated || (!pgSettingsRows[0]?.lastScheduledRunAt && Boolean(sqliteSettings.last_scheduled_run_at))))
      ) {
        const intervalMin = Number(sqliteSettings.schedule_interval_minutes ?? 120) || 120;
        const lastRun = String(sqliteSettings.last_scheduled_run_at || '');
        const baseTs = lastRun ? Date.parse(lastRun) : Date.now();
        const nextRunIso = new Date((Number.isNaN(baseTs) ? Date.now() : baseTs) + intervalMin * 60 * 1000).toISOString();
        await executor
          .insert(integrationSettings)
          .values({
            id: 1,
            minMatchScoreNotify: Number(sqliteSettings.min_match_score_notify ?? 90),
            whatsappOptIn: Number(sqliteSettings.whatsapp_opt_in ?? 0),
            whatsappRecipientPhone: recipientPhone,
            whatsappTemplateNewMatch: String(sqliteSettings.whatsapp_template_new_match || 'prarts_new_job_match'),
            whatsappTemplateApproval: String(sqliteSettings.whatsapp_template_approval || 'prarts_job_approval_needed'),
            whatsappTemplatePrep: String(sqliteSettings.whatsapp_template_prep || 'prarts_application_ready'),
            whatsappTemplateStatus: String(sqliteSettings.whatsapp_template_status || 'prarts_application_status'),
            whatsappTemplateLang: String(sqliteSettings.whatsapp_template_lang || 'en'),
            scheduleEnabled: Number(sqliteSettings.schedule_enabled ?? 1),
            scheduleIntervalMinutes: intervalMin,
            lastScheduledRunAt: lastRun,
            nextScheduledRunAt: nextRunIso,
            updatedAt: sqliteUpdated || new Date().toISOString(),
          })
          .onConflictDoUpdate({
            target: integrationSettings.id,
            set: {
              minMatchScoreNotify: Number(sqliteSettings.min_match_score_notify ?? 90),
              whatsappOptIn: Number(sqliteSettings.whatsapp_opt_in ?? 0),
              whatsappRecipientPhone: recipientPhone,
              whatsappTemplateNewMatch: String(sqliteSettings.whatsapp_template_new_match || 'prarts_new_job_match'),
              whatsappTemplateApproval: String(sqliteSettings.whatsapp_template_approval || 'prarts_job_approval_needed'),
              whatsappTemplatePrep: String(sqliteSettings.whatsapp_template_prep || 'prarts_application_ready'),
              whatsappTemplateStatus: String(sqliteSettings.whatsapp_template_status || 'prarts_application_status'),
              whatsappTemplateLang: String(sqliteSettings.whatsapp_template_lang || 'en'),
              scheduleEnabled: Number(sqliteSettings.schedule_enabled ?? 1),
              scheduleIntervalMinutes: intervalMin,
              lastScheduledRunAt: lastRun,
              nextScheduledRunAt: nextRunIso,
              updatedAt: sqliteUpdated || new Date().toISOString(),
            },
          });
        report.migratedCounts.settingsUpdated = true;
      }
    }

    // 4. Discovery sources (match existing by name+endpointUrl, insert missing)
    const sqliteSources = safeAll('SELECT * FROM discovery_sources ORDER BY id ASC');
    const existingPgSources = await executor.select().from(discoverySources);
    const sourceIdMap = new Map<number, number>();

    for (const s of sqliteSources) {
      const oldId = Number(s.id);
      const name = String(s.name || '');
      const endpointUrl = String(s.endpoint_url || '');
      const match = existingPgSources.find((pg) => pg.name === name && pg.endpointUrl === endpointUrl);
      if (match) {
        sourceIdMap.set(oldId, match.id);
      } else {
        const [inserted] = await executor
          .insert(discoverySources)
          .values({
            name,
            sourceType: String(s.source_type || 'rss_atom'),
            sourcePlatform: String(s.source_platform || 'Company Careers'),
            endpointUrl,
            configJson: String(s.config_json || '{}'),
            enabled: Number(s.enabled ?? 1),
            lastCheckedAt: s.last_checked_at ? String(s.last_checked_at) : null,
            lastStatus: s.last_status ? String(s.last_status) : null,
            lastError: s.last_error ? String(s.last_error) : null,
            createdAt: String(s.created_at || new Date().toISOString()),
          })
          .returning();
        if (inserted) {
          sourceIdMap.set(oldId, inserted.id);
          report.migratedCounts.sourcesInserted += 1;
        }
      }
    }

    // 5. Jobs (idempotent by dedupe_key)
    const sqliteJobs = safeAll('SELECT * FROM jobs ORDER BY id ASC');
    const jobIdMap = new Map<number, number>();
    for (const j of sqliteJobs) {
      const oldJobId = Number(j.id);
      const dedupeKey = String(j.dedupe_key || '');
      if (!dedupeKey) continue;
      const mappedSourceId = j.source_id ? (sourceIdMap.get(Number(j.source_id)) ?? null) : null;
      const inserted = await executor
        .insert(jobs)
        .values({
          dedupeKey,
          externalId: j.external_id ? String(j.external_id) : null,
          sourceId: mappedSourceId,
          sourceName: String(j.source_name || 'Imported'),
          sourceCategory: String(j.source_category || 'Manual Entries'),
          sourcePriority: Number(j.source_priority ?? 5),
          companyName: String(j.company_name || ''),
          title: String(j.title || ''),
          jobUrl: String(j.job_url || ''),
          location: String(j.location || ''),
          workMode: String(j.work_mode || ''),
          salaryInfo: String(j.salary_info || ''),
          experienceRequired: String(j.experience_required || ''),
          regionBucket: String(j.region_bucket || 'Unclassified'),
          postedAt: String(j.posted_at || ''),
          expiresAt: String(j.expires_at || ''),
          isExpired: Number(j.is_expired ?? 0),
          descriptionText: String(j.description_text || ''),
          responsibilitiesJson: String(j.responsibilities_json || '[]'),
          matchScore: j.match_score === null || j.match_score === undefined ? null : Number(j.match_score),
          isRelevant: j.is_relevant === null || j.is_relevant === undefined ? null : Number(j.is_relevant),
          matchingSkillsJson: String(j.matching_skills_json || '[]'),
          missingSkillsJson: String(j.missing_skills_json || '[]'),
          experienceSuitability: String(j.experience_suitability || ''),
          recommendedResume: String(j.recommended_resume || ''),
          aiRationale: String(j.ai_rationale || ''),
          aiModel: String(j.ai_model || ''),
          status: String(j.status || 'New'),
          isSaved: Number(j.is_saved ?? 0),
          createdAt: String(j.created_at || new Date().toISOString()),
          updatedAt: String(j.updated_at || new Date().toISOString()),
        })
        .onConflictDoNothing({ target: jobs.dedupeKey })
        .returning({ id: jobs.id });

      if (inserted[0]) {
        jobIdMap.set(oldJobId, inserted[0].id);
        report.migratedCounts.jobsInserted += 1;
      } else {
        const existing = await executor
          .select({ id: jobs.id })
          .from(jobs)
          .where(eq(jobs.dedupeKey, dedupeKey))
          .limit(1);
        if (existing[0]) {
          jobIdMap.set(oldJobId, existing[0].id);
        }
      }
    }

    // 6. Applications (idempotent by mapped jobId)
    const sqliteApps = safeAll('SELECT * FROM applications ORDER BY id ASC');
    const appIdMap = new Map<number, number>();
    for (const a of sqliteApps) {
      const oldAppId = Number(a.id);
      const mappedJobId = jobIdMap.get(Number(a.job_id));
      if (!mappedJobId) continue;

      const inserted = await executor
        .insert(applications)
        .values({
          jobId: mappedJobId,
          companyName: String(a.company_name || ''),
          jobTitle: String(a.job_title || ''),
          jobUrl: String(a.job_url || ''),
          jobSource: String(a.job_source || ''),
          matchScore: a.match_score === null || a.match_score === undefined ? null : Number(a.match_score),
          resumeVersion: String(a.resume_version || ''),
          recommendedRationale: String(a.recommended_rationale || ''),
          coverLetter: String(a.cover_letter || ''),
          screeningQaJson: String(a.screening_qa_json || '[]'),
          preparedFieldsJson: String(a.prepared_fields_json || '[]'),
          missingInfoJson: String(a.missing_info_json || '[]'),
          applicationDate: String(a.application_date || ''),
          approvedAt: String(a.approved_at || ''),
          rejectedAt: String(a.rejected_at || ''),
          submittedConfirmedAt: String(a.submitted_confirmed_at || ''),
          status: String(a.status || 'Awaiting Approval'),
          notes: String(a.notes || ''),
          createdAt: String(a.created_at || new Date().toISOString()),
          updatedAt: String(a.updated_at || new Date().toISOString()),
        })
        .onConflictDoNothing({ target: applications.jobId })
        .returning({ id: applications.id });

      if (inserted[0]) {
        appIdMap.set(oldAppId, inserted[0].id);
        report.migratedCounts.applicationsInserted += 1;
      } else {
        const existing = await executor
          .select({ id: applications.id })
          .from(applications)
          .where(eq(applications.jobId, mappedJobId))
          .limit(1);
        if (existing[0]) {
          appIdMap.set(oldAppId, existing[0].id);
        }
      }
    }

    // 7. Logs (only once or if target log tables are empty)
    const [{ value: pgNotifCount }] = await executor.select({ value: count() }).from(notificationLogs);
    if (Number(pgNotifCount) === 0) {
      const sqliteNotifs = safeAll('SELECT * FROM notification_logs ORDER BY id ASC');
      for (const n of sqliteNotifs) {
        await executor.insert(notificationLogs).values({
          jobId: n.job_id ? (jobIdMap.get(Number(n.job_id)) ?? null) : null,
          eventType: String(n.event_type || 'info'),
          recipientPhone: String(n.recipient_phone || ''),
          templateName: String(n.template_name || ''),
          messagePreview: String(n.message_preview || ''),
          status: String(n.status || ''),
          providerMessageId: String(n.provider_message_id || ''),
          errorDetail: String(n.error_detail || ''),
          createdAt: String(n.created_at || new Date().toISOString()),
        });
        report.migratedCounts.notificationLogsInserted += 1;
      }
    }

    const [{ value: pgSchedCount }] = await executor.select({ value: count() }).from(schedulerLogs);
    if (Number(pgSchedCount) === 0) {
      const sqliteSched = safeAll('SELECT * FROM scheduler_logs ORDER BY id ASC');
      for (const r of sqliteSched) {
        await executor.insert(schedulerLogs).values({
          runType: String(r.run_type || 'manual'),
          sourcesChecked: Number(r.sources_checked ?? 0),
          jobsFound: Number(r.jobs_found ?? 0),
          duplicatesSkipped: Number(r.duplicates_skipped ?? 0),
          matchesCreated: Number(r.matches_created ?? 0),
          notificationsSent: Number(r.notifications_sent ?? 0),
          status: String(r.status || 'completed'),
          summary: String(r.summary || ''),
          errorDetail: '',
          nextRunAt: '',
          createdAt: String(r.created_at || new Date().toISOString()),
        });
        report.migratedCounts.schedulerLogsInserted += 1;
      }
    }

    if (existingMarker.length === 0) {
      const sqliteAudits = safeAll('SELECT * FROM audit_logs ORDER BY id ASC');
      for (const a of sqliteAudits) {
        await executor.insert(auditLogs).values({
          eventType: String(a.event_type || 'info'),
          jobId: a.job_id ? (jobIdMap.get(Number(a.job_id)) ?? null) : null,
          applicationId: a.application_id ? (appIdMap.get(Number(a.application_id)) ?? null) : null,
          actor: String(a.actor || 'system'),
          summary: String(a.summary || ''),
          detailsJson: String(a.details_json || '{}'),
          createdAt: String(a.created_at || new Date().toISOString()),
        });
        report.migratedCounts.auditLogsInserted += 1;
      }

      await executor.insert(auditLogs).values({
        eventType: 'sqlite_migration_completed',
        actor: 'system',
        summary: `Non-destructive SQLite -> Cloud SQL PostgreSQL migration completed (jobs=${report.migratedCounts.jobsInserted}, applications=${report.migratedCounts.applicationsInserted}, sources=${report.migratedCounts.sourcesInserted}).`,
        detailsJson: JSON.stringify(report.migratedCounts),
        createdAt: new Date().toISOString(),
      });
    }

    return report;
  } finally {
    sqlite.close();
  }
}

export async function runRepeatableSqliteMigration(): Promise<MigrationReport> {
  return db.transaction((tx) => importFromSqliteIfPresent(tx, false));
}

// Allow direct CLI execution via: npx tsx server/migrate-sqlite.ts
const isCliEntry = process.argv[1] && path.basename(process.argv[1]) === 'migrate-sqlite.ts';
if (isCliEntry) {
  runRepeatableSqliteMigration()
    .then((report) => {
      console.log('SQLite -> Cloud SQL migration report:', JSON.stringify(report, null, 2));
      process.exit(0);
    })
    .catch((err) => {
      console.error('Migration failed:', err);
      process.exit(1);
    });
}
