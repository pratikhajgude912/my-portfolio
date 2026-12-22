import { relations } from 'drizzle-orm';
import {
  doublePrecision,
  index,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  createdAt: timestamp('created_at').defaultNow(),
});

export const authConfig = pgTable('auth_config', {
  id: integer('id').primaryKey(),
  passwordHash: text('password_hash').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const profile = pgTable('profile', {
  id: integer('id').primaryKey(),
  fullName: text('full_name').notNull(),
  headline: text('headline').notNull(),
  email: text('email').notNull(),
  phone: text('phone').notNull(),
  location: text('location').notNull(),
  portfolioUrl: text('portfolio_url').notNull(),
  linkedinUrl: text('linkedin_url').notNull(),
  behanceUrl: text('behance_url').notNull(),
  yearsExperience: doublePrecision('years_experience').notNull(),
  targetRolesJson: text('target_roles_json').notNull(),
  skillsJson: text('skills_json').notNull(),
  toolsJson: text('tools_json').notNull(),
  preferredLocationsJson: text('preferred_locations_json').notNull(),
  workModesJson: text('work_modes_json').notNull(),
  salaryExpectation: text('salary_expectation').notNull(),
  resumeVersionsJson: text('resume_versions_json').notNull(),
  experienceSummary: text('experience_summary').notNull(),
  educationSummary: text('education_summary').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const discoverySources = pgTable('discovery_sources', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  sourceType: text('source_type').notNull(),
  sourcePlatform: text('source_platform').notNull(),
  endpointUrl: text('endpoint_url').notNull(),
  configJson: text('config_json').notNull().default('{}'),
  enabled: integer('enabled').notNull().default(1),
  lastCheckedAt: text('last_checked_at'),
  lastStatus: text('last_status'),
  lastError: text('last_error'),
  createdAt: text('created_at').notNull(),
});

export const jobs = pgTable('jobs', {
  id: serial('id').primaryKey(),
  dedupeKey: text('dedupe_key').notNull().unique(),
  externalId: text('external_id'),
  sourceId: integer('source_id').references(() => discoverySources.id, { onDelete: 'set null' }),
  sourceName: text('source_name').notNull(),
  sourceCategory: text('source_category').notNull().default('Manual Entries'),
  sourcePriority: integer('source_priority').notNull().default(5),
  companyName: text('company_name').notNull(),
  title: text('title').notNull(),
  jobUrl: text('job_url').notNull(),
  location: text('location').notNull().default(''),
  workMode: text('work_mode').notNull().default(''),
  salaryInfo: text('salary_info').notNull().default(''),
  experienceRequired: text('experience_required').notNull().default(''),
  regionBucket: text('region_bucket').notNull().default('Unclassified'),
  postedAt: text('posted_at').notNull().default(''),
  expiresAt: text('expires_at').notNull().default(''),
  isExpired: integer('is_expired').notNull().default(0),
  descriptionText: text('description_text').notNull().default(''),
  responsibilitiesJson: text('responsibilities_json').notNull().default('[]'),
  matchScore: integer('match_score'),
  isRelevant: integer('is_relevant'),
  matchingSkillsJson: text('matching_skills_json').notNull().default('[]'),
  missingSkillsJson: text('missing_skills_json').notNull().default('[]'),
  experienceSuitability: text('experience_suitability').notNull().default(''),
  recommendedResume: text('recommended_resume').notNull().default(''),
  aiRationale: text('ai_rationale').notNull().default(''),
  aiModel: text('ai_model').notNull().default(''),
  status: text('status').notNull().default('New'),
  isSaved: integer('is_saved').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const applications = pgTable('applications', {
  id: serial('id').primaryKey(),
  jobId: integer('job_id')
    .notNull()
    .unique()
    .references(() => jobs.id, { onDelete: 'cascade' }),
  companyName: text('company_name').notNull(),
  jobTitle: text('job_title').notNull(),
  jobUrl: text('job_url').notNull(),
  jobSource: text('job_source').notNull(),
  matchScore: integer('match_score'),
  resumeVersion: text('resume_version').notNull().default(''),
  recommendedRationale: text('recommended_rationale').notNull().default(''),
  coverLetter: text('cover_letter').notNull().default(''),
  screeningQaJson: text('screening_qa_json').notNull().default('[]'),
  preparedFieldsJson: text('prepared_fields_json').notNull().default('[]'),
  missingInfoJson: text('missing_info_json').notNull().default('[]'),
  applicationDate: text('application_date').notNull().default(''),
  approvedAt: text('approved_at').notNull().default(''),
  rejectedAt: text('rejected_at').notNull().default(''),
  submittedConfirmedAt: text('submitted_confirmed_at').notNull().default(''),
  status: text('status').notNull().default('Awaiting Approval'),
  notes: text('notes').notNull().default(''),
  createdAt: text('created_at').notNull().default(''),
  updatedAt: text('updated_at').notNull(),
});

export const auditLogs = pgTable('audit_logs', {
  id: serial('id').primaryKey(),
  eventType: text('event_type').notNull(),
  jobId: integer('job_id').references(() => jobs.id, { onDelete: 'set null' }),
  applicationId: integer('application_id').references(() => applications.id, { onDelete: 'set null' }),
  actor: text('actor').notNull().default('system'),
  summary: text('summary').notNull(),
  detailsJson: text('details_json').notNull().default('{}'),
  createdAt: text('created_at').notNull(),
});

export const notificationLogs = pgTable('notification_logs', {
  id: serial('id').primaryKey(),
  jobId: integer('job_id').references(() => jobs.id, { onDelete: 'set null' }),
  eventType: text('event_type').notNull(),
  recipientPhone: text('recipient_phone').notNull().default(''),
  templateName: text('template_name').notNull().default(''),
  messagePreview: text('message_preview').notNull(),
  status: text('status').notNull(),
  providerMessageId: text('provider_message_id').notNull().default(''),
  errorDetail: text('error_detail').notNull().default(''),
  createdAt: text('created_at').notNull(),
});

export const schedulerLogs = pgTable('scheduler_logs', {
  id: serial('id').primaryKey(),
  runType: text('run_type').notNull(),
  sourcesChecked: integer('sources_checked').notNull().default(0),
  jobsFound: integer('jobs_found').notNull().default(0),
  duplicatesSkipped: integer('duplicates_skipped').notNull().default(0),
  matchesCreated: integer('matches_created').notNull().default(0),
  notificationsSent: integer('notifications_sent').notNull().default(0),
  status: text('status').notNull(),
  summary: text('summary').notNull(),
  errorDetail: text('error_detail').notNull().default(''),
  nextRunAt: text('next_run_at').notNull().default(''),
  createdAt: text('created_at').notNull(),
});

export const integrationSettings = pgTable('integration_settings', {
  id: integer('id').primaryKey(),
  minMatchScoreNotify: integer('min_match_score_notify').notNull().default(90),
  whatsappOptIn: integer('whatsapp_opt_in').notNull().default(0),
  whatsappRecipientPhone: text('whatsapp_recipient_phone').notNull().default(''),
  whatsappTemplateNewMatch: text('whatsapp_template_new_match').notNull().default('prarts_new_job_match'),
  whatsappTemplateApproval: text('whatsapp_template_approval').notNull().default('prarts_job_approval_needed'),
  whatsappTemplatePrep: text('whatsapp_template_prep').notNull().default('prarts_application_ready'),
  whatsappTemplateStatus: text('whatsapp_template_status').notNull().default('prarts_application_status'),
  whatsappTemplateLang: text('whatsapp_template_lang').notNull().default('en'),
  scheduleEnabled: integer('schedule_enabled').notNull().default(1),
  scheduleIntervalMinutes: integer('schedule_interval_minutes').notNull().default(120),
  lastScheduledRunAt: text('last_scheduled_run_at').notNull().default(''),
  nextScheduledRunAt: text('next_scheduled_run_at').notNull().default(''),
  updatedAt: text('updated_at').notNull(),
});

export const analyticsSessions = pgTable(
  'analytics_sessions',
  {
    id: serial('id').primaryKey(),
    sessionKey: text('session_key').notNull().unique(),
    visitorHash: text('visitor_hash').notNull(),
    isReturning: integer('is_returning').notNull().default(0),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
    durationSeconds: integer('duration_seconds').notNull().default(0),
    pageViews: integer('page_views').notNull().default(1),
    entryPage: text('entry_page').notNull().default('home'),
    referrerSource: text('referrer_source').notNull().default('Direct'),
    referrerUrl: text('referrer_url').notNull().default(''),
    referrerHost: text('referrer_host').notNull().default(''),
    countryCode: text('country_code').notNull().default(''),
    countryName: text('country_name').notNull().default(''),
    regionName: text('region_name').notNull().default(''),
    cityName: text('city_name').notNull().default(''),
    geoSource: text('geo_source').notNull().default('unavailable'),
    deviceType: text('device_type').notNull().default('Unknown'),
    browserName: text('browser_name').notNull().default('Other'),
    isBot: integer('is_bot').notNull().default(0),
  },
  (table) => [
    index('idx_analytics_sessions_started_at').on(table.startedAt),
    index('idx_analytics_sessions_last_seen_at').on(table.lastSeenAt),
    index('idx_analytics_sessions_visitor_hash').on(table.visitorHash),
  ],
);

export const analyticsEvents = pgTable(
  'analytics_events',
  {
    id: serial('id').primaryKey(),
    eventKey: text('event_key').notNull().unique(),
    sessionKey: text('session_key').notNull(),
    visitorHash: text('visitor_hash').notNull(),
    eventType: text('event_type').notNull(),
    pageKey: text('page_key').notNull(),
    pageLabel: text('page_label').notNull().default(''),
    target: text('target').notNull().default(''),
    metaJson: text('meta_json').notNull().default('{}'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_analytics_events_created_at').on(table.createdAt),
    index('idx_analytics_events_type_created').on(table.eventType, table.createdAt),
    index('idx_analytics_events_session_key').on(table.sessionKey),
    index('idx_analytics_events_page_key').on(table.pageKey),
  ],
);

export const httpTelemetryLogs = pgTable(
  'http_telemetry_logs',
  {
    id: serial('id').primaryKey(),
    method: text('method').notNull(),
    path: text('path').notNull(),
    statusCode: integer('status_code').notNull(),
    durationMs: integer('duration_ms').notNull().default(0),
    category: text('category').notNull().default('page'),
    errorKind: text('error_kind').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_http_telemetry_created_at').on(table.createdAt),
    index('idx_http_telemetry_status_created').on(table.statusCode, table.createdAt),
    index('idx_http_telemetry_path').on(table.path),
  ],
);

export const discoverySourcesRelations = relations(discoverySources, ({ many }) => ({
  jobs: many(jobs),
}));

export const jobsRelations = relations(jobs, ({ one, many }) => ({
  source: one(discoverySources, {
    fields: [jobs.sourceId],
    references: [discoverySources.id],
  }),
  application: one(applications, {
    fields: [jobs.id],
    references: [applications.jobId],
  }),
  auditLogs: many(auditLogs),
  notificationLogs: many(notificationLogs),
}));

export const applicationsRelations = relations(applications, ({ one, many }) => ({
  job: one(jobs, {
    fields: [applications.jobId],
    references: [jobs.id],
  }),
  auditLogs: many(auditLogs),
}));
