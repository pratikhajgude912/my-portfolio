export type SourceCategory =
  | 'LinkedIn'
  | 'Naukri'
  | 'Company Careers'
  | 'Public Feeds'
  | 'Manual Entries';

export type RegionBucket =
  | 'India'
  | 'International Remote (India Eligible)'
  | 'Outside India / Restricted'
  | 'Unclassified';

export type JobStatus =
  | 'New'
  | 'Matched'
  | 'Awaiting Approval'
  | 'Approved'
  | 'Submitted'
  | 'Interview'
  | 'Rejected'
  | 'Withdrawn';

export type DashboardSection =
  | 'overview'
  | 'analytics'
  | 'matched'
  | 'approvals'
  | 'applications'
  | 'saved'
  | 'settings';

export interface AuthStatus {
  authenticated: boolean;
  email?: string;
}

export interface ProfileData {
  full_name: string;
  headline: string;
  email: string;
  phone: string;
  location: string;
  portfolio_url: string;
  linkedin_url: string;
  behance_url: string;
  years_experience: number;
  target_roles: string[];
  skills: string[];
  tools: string[];
  preferred_locations: string[];
  work_modes: string[];
  salary_expectation: string;
  resume_versions: Array<{ id: string; name: string; focus: string; fileRef: string }>;
  experience_summary: string;
  education_summary: string;
  updated_at: string;
}

export interface JobItem {
  id: number;
  source_id: number | null;
  source_name: string;
  source_category: SourceCategory;
  source_priority: number;
  company_name: string;
  title: string;
  job_url: string;
  location: string;
  work_mode: string;
  salary_info: string;
  experience_required: string;
  region_bucket: RegionBucket;
  posted_at: string;
  expires_at: string;
  is_expired: boolean;
  description_text: string;
  responsibilities: string[];
  match_score: number | null;
  is_relevant: boolean | null;
  matching_skills: string[];
  missing_skills: string[];
  experience_suitability: string;
  recommended_resume: string;
  ai_rationale: string;
  ai_model: string;
  status: JobStatus;
  is_saved: boolean;
  created_at: string;
  updated_at: string;
}

export interface PreparedFormField {
  fieldName: string;
  fieldValue: string;
  sourceBasis: string;
}

export interface MissingInfoItem {
  fieldKey: string;
  question: string;
  reason: string;
  ownerResponse?: string;
}

export interface ApplicationItem {
  id: number;
  job_id: number;
  company_name: string;
  job_title: string;
  job_url: string;
  job_source: string;
  match_score: number | null;
  resume_version: string;
  recommended_rationale: string;
  cover_letter: string;
  screening_qa: Array<{ question: string; answer: string }>;
  prepared_fields: PreparedFormField[];
  missing_info: MissingInfoItem[];
  application_date: string;
  approved_at: string;
  rejected_at: string;
  submitted_confirmed_at: string;
  status: JobStatus;
  notes: string;
  created_at: string;
  updated_at: string;
}

export interface AuditLogItem {
  id: number;
  event_type: string;
  job_id: number | null;
  application_id: number | null;
  actor: string;
  summary: string;
  details: Record<string, unknown>;
  created_at: string;
}

export interface DiscoverySourceItem {
  id: number;
  name: string;
  source_type: string;
  source_platform: string;
  endpoint_url: string;
  enabled: boolean;
  last_checked_at: string;
  last_status: string;
  last_error: string;
}

export interface NotificationLogItem {
  id: number;
  job_id: number | null;
  event_type: string;
  recipient_phone: string;
  template_name: string;
  message_preview: string;
  status: string;
  provider_message_id: string;
  error_detail: string;
  created_at: string;
}

export interface SchedulerLogItem {
  id: number;
  run_type: string;
  sources_checked: number;
  jobs_found: number;
  duplicates_skipped: number;
  matches_created: number;
  notifications_sent: number;
  status: string;
  summary: string;
  error_detail?: string;
  next_run_at?: string;
  created_at: string;
}

export interface OverviewResponse {
  stats: {
    totalJobs: number;
    matchedJobs: number;
    unscoredCount: number;
    indiaJobs: number;
    intlRemoteJobs: number;
    pendingApprovals: number;
    approvedReady: number;
    submittedCount: number;
    interviewCount: number;
    savedCount: number;
  };
  integrations: {
    geminiConfigured: boolean;
    geminiModel: string;
    whatsapp: {
      accessTokenConfigured: boolean;
      phoneNumberIdConfigured: boolean;
      ready: boolean;
    };
    whatsappOptIn: boolean;
    emailAlertWebhookConfigured: boolean;
    cronSecretConfigured: boolean;
    oidcSchedulerConfigured?: boolean;
    scheduleEnabled?: boolean;
    scheduleIntervalMinutes?: number;
    lastScheduledRunAt?: string;
    nextScheduledRunAt?: string;
    highMatchThreshold?: number;
  };
  recentJobs: JobItem[];
  recentNotifications: NotificationLogItem[];
  recentRuns: SchedulerLogItem[];
  recentAuditLogs?: AuditLogItem[];
}

export interface IntegrationSettings {
  min_match_score_notify: number;
  whatsapp_opt_in: boolean;
  whatsapp_recipient_phone: string;
  whatsapp_template_new_match: string;
  whatsapp_template_approval: string;
  whatsapp_template_prep: string;
  whatsapp_template_status: string;
  whatsapp_template_lang: string;
  schedule_enabled: boolean;
  schedule_interval_minutes: number;
  last_scheduled_run_at: string;
  next_scheduled_run_at?: string;
}
