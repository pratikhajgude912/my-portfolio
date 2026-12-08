import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const DB_PATH = path.join(DATA_DIR, 'job-assistant.db');

fs.mkdirSync(DATA_DIR, { recursive: true });

export const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
  CREATE TABLE IF NOT EXISTS auth_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    password_hash TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS profile (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    full_name TEXT NOT NULL,
    headline TEXT NOT NULL,
    email TEXT NOT NULL,
    phone TEXT NOT NULL,
    location TEXT NOT NULL,
    portfolio_url TEXT NOT NULL,
    linkedin_url TEXT NOT NULL,
    behance_url TEXT NOT NULL,
    years_experience REAL NOT NULL,
    target_roles_json TEXT NOT NULL,
    skills_json TEXT NOT NULL,
    tools_json TEXT NOT NULL,
    preferred_locations_json TEXT NOT NULL,
    work_modes_json TEXT NOT NULL,
    salary_expectation TEXT NOT NULL,
    resume_versions_json TEXT NOT NULL,
    experience_summary TEXT NOT NULL,
    education_summary TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS discovery_sources (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    source_type TEXT NOT NULL,
    source_platform TEXT NOT NULL,
    endpoint_url TEXT NOT NULL,
    config_json TEXT NOT NULL DEFAULT '{}',
    enabled INTEGER NOT NULL DEFAULT 1,
    last_checked_at TEXT,
    last_status TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dedupe_key TEXT NOT NULL UNIQUE,
    external_id TEXT,
    source_id INTEGER,
    source_name TEXT NOT NULL,
    company_name TEXT NOT NULL,
    title TEXT NOT NULL,
    job_url TEXT NOT NULL,
    location TEXT NOT NULL DEFAULT '',
    work_mode TEXT NOT NULL DEFAULT '',
    salary_info TEXT NOT NULL DEFAULT '',
    posted_at TEXT NOT NULL DEFAULT '',
    expires_at TEXT NOT NULL DEFAULT '',
    is_expired INTEGER NOT NULL DEFAULT 0,
    description_text TEXT NOT NULL DEFAULT '',
    responsibilities_json TEXT NOT NULL DEFAULT '[]',
    match_score INTEGER,
    matching_skills_json TEXT NOT NULL DEFAULT '[]',
    missing_skills_json TEXT NOT NULL DEFAULT '[]',
    experience_suitability TEXT NOT NULL DEFAULT '',
    recommended_resume TEXT NOT NULL DEFAULT '',
    ai_rationale TEXT NOT NULL DEFAULT '',
    ai_model TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'New',
    is_saved INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (source_id) REFERENCES discovery_sources(id) ON DELETE SET NULL
  );

  CREATE TABLE IF NOT EXISTS applications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER NOT NULL UNIQUE,
    company_name TEXT NOT NULL,
    job_title TEXT NOT NULL,
    job_url TEXT NOT NULL,
    job_source TEXT NOT NULL,
    match_score INTEGER,
    resume_version TEXT NOT NULL DEFAULT '',
    recommended_rationale TEXT NOT NULL DEFAULT '',
    cover_letter TEXT NOT NULL DEFAULT '',
    screening_qa_json TEXT NOT NULL DEFAULT '[]',
    application_date TEXT NOT NULL DEFAULT '',
    approved_at TEXT NOT NULL DEFAULT '',
    submitted_confirmed_at TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'Awaiting Approval',
    notes TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS notification_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id INTEGER,
    event_type TEXT NOT NULL,
    recipient_phone TEXT NOT NULL DEFAULT '',
    template_name TEXT NOT NULL DEFAULT '',
    message_preview TEXT NOT NULL,
    status TEXT NOT NULL,
    provider_message_id TEXT NOT NULL DEFAULT '',
    error_detail TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE SET NULL
  );

  CREATE TABLE IF NOT EXISTS scheduler_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_type TEXT NOT NULL,
    sources_checked INTEGER NOT NULL DEFAULT 0,
    jobs_found INTEGER NOT NULL DEFAULT 0,
    duplicates_skipped INTEGER NOT NULL DEFAULT 0,
    matches_created INTEGER NOT NULL DEFAULT 0,
    notifications_sent INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    summary TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS integration_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    min_match_score_notify INTEGER NOT NULL DEFAULT 80,
    whatsapp_opt_in INTEGER NOT NULL DEFAULT 0,
    whatsapp_recipient_phone TEXT NOT NULL DEFAULT '',
    whatsapp_template_new_match TEXT NOT NULL DEFAULT 'prarts_new_job_match',
    whatsapp_template_approval TEXT NOT NULL DEFAULT 'prarts_job_approval_needed',
    whatsapp_template_prep TEXT NOT NULL DEFAULT 'prarts_application_ready',
    whatsapp_template_status TEXT NOT NULL DEFAULT 'prarts_application_status',
    whatsapp_template_lang TEXT NOT NULL DEFAULT 'en',
    schedule_enabled INTEGER NOT NULL DEFAULT 0,
    schedule_interval_minutes INTEGER NOT NULL DEFAULT 60,
    last_scheduled_run_at TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  );
`);

export const VALID_STATUSES = [
  'New',
  'Matched',
  'Awaiting Approval',
  'Approved',
  'Submitted',
  'Interview',
  'Rejected',
  'Withdrawn',
] as const;

export type JobStatus = (typeof VALID_STATUSES)[number];

export interface ProfileRecord {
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

const nowIso = () => new Date().toISOString();

// Seed verified PRARTS profile data strictly from existing portfolio & resume facts
const existingProfile = db.prepare('SELECT id FROM profile WHERE id = 1').get();
if (!existingProfile) {
  db.prepare(`
    INSERT INTO profile (
      id, full_name, headline, email, phone, location, portfolio_url, linkedin_url, behance_url,
      years_experience, target_roles_json, skills_json, tools_json, preferred_locations_json,
      work_modes_json, salary_expectation, resume_versions_json, experience_summary,
      education_summary, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    1,
    'Pratik Hajgude',
    'Multidisciplinary Creative Designer | Visual Communication, UI/UX & Presentation Design',
    'pratikhajgude912@gmail.com',
    '+91 95618 43630',
    'Solapur, Maharashtra, India',
    'https://prarts-design-07.ai.studio/',
    'https://www.linkedin.com/in/pratik-hajgude-447226114/',
    'https://www.behance.net/pratik08',
    8,
    JSON.stringify([
      'Graphic Designer',
      'Creative Designer',
      'Visual Designer',
      'UI/UX Designer',
      'Presentation / PowerPoint Designer',
    ]),
    JSON.stringify([
      'Graphic Design',
      'Visual Communication',
      'Brand Identity & Branding',
      'UI/UX Design',
      'Presentation & PowerPoint Design',
      'Packaging Design',
      'Print Design',
      'Social Media Design',
      'Infographics & Data Visualization',
      'Editorial & Report Layout',
      'Corporate & Investor Pitch Decks',
      'AI-Assisted Creative Workflows',
    ]),
    JSON.stringify([
      'Adobe Photoshop',
      'Adobe Illustrator',
      'Adobe InDesign',
      'Adobe XD',
      'Adobe Premiere Pro',
      'Figma',
      'Microsoft PowerPoint',
      'Microsoft Word',
      'Microsoft Excel',
    ]),
    JSON.stringify(['Pune', 'Mumbai', 'Bengaluru', 'Remote (India / Global)']),
    JSON.stringify(['Hybrid', 'Remote', 'On-site']),
    'Open to discussion (update in Settings)',
    JSON.stringify([
      {
        id: 'editorial-pdf',
        name: 'Editorial Board Resume PDF (Pratik_Hajgude_Resume.pdf)',
        focus: 'Creative Designer, Brand Identity, Visual Design & Studio Portfolios',
        fileRef: '/Pratik_Hajgude_Resume.pdf',
      },
      {
        id: 'ats-general',
        name: 'ATS Plain-Text Standard Resume',
        focus: 'Corporate portals, LinkedIn/Naukri Easy Apply & Multi-disciplinary Graphic Design',
        fileRef: 'PRARTS ATS Plain-Text Version',
      },
      {
        id: 'uiux-focus',
        name: 'UI/UX & Digital Product Portfolio Resume',
        focus: 'UI/UX Designer, Web & Mobile Interfaces (Trendcast, TrioXeon, Fresh Farm, Ashra Filter)',
        fileRef: 'PRARTS Portfolio + ATS UI/UX Emphasis',
      },
      {
        id: 'presentation-focus',
        name: 'Presentation & Executive Communication Resume',
        focus: 'Presentation / PowerPoint Designer, Consulting Decks & Research Reports (ICR, SkyQuest, Quince)',
        fileRef: 'PRARTS Portfolio + Executive Deck Emphasis',
      },
    ]),
    [
      'Creative Designer | Chittlesoft Solutions, Pune | Mar 2025 - Present: Deliver corporate slide decks, analytical reports, marketing graphics, and brand-aligned UI/UX touchpoints; integrate AI-assisted creative workflows.',
      'Graphics Team Lead | SkyQuest, Ahmedabad | Aug 2024 - Feb 2025: Oversaw visual quality and brand consistency across syndicated publications, client decks, and digital product UI.',
      'Graphics Team Lead | Quince Market Insights, Pune | Aug 2021 - Jul 2024: Standardized report templates, executive slide systems, brand assets, custom illustrations, and user-centered digital interfaces.',
      'Senior Graphics Designer | Market Research Future, Pune | Feb 2021 - Jul 2021: Partnered with analysts and marketing specialists on rapid-turnaround data charts, sales decks, and PDF reports.',
      'Senior Graphics Designer | Contrive Datum Insights, Pune | Jan 2020 - Dec 2020: Created modular B2B PowerPoint templates and executive infographics engineered for clear insight scanning.',
      'Senior Graphics Designer | Databridge Market Research, Pune | Mar 2018 - Dec 2019: Designed bespoke editorial illustrations, print collateral, and digital campaign visuals.',
      'Graphics Designer | Allied Analytics LLP, Pune | Oct 2016 - Feb 2018: Built analytical data charts, formatted long-form research reports, and assembled client presentation slides.',
    ].join('\n'),
    [
      'User Experience Design (UX Design) | LearnVern Pvt Ltd | Jan 2025 - Mar 2025',
      'B.A. 3rd Year (Appeared) | Tilak University, Pune | 2016',
      'Graphics & Web Design | Arena Multimedia, Pune | 2014 - 2015',
      'H.S.C. (Higher Secondary Certificate) | Pune Board | 2011 - 2012',
      'S.S.C. (Secondary School Certificate) | Pune Board | 2009 - 2010',
      'Drawing Examination (B Grade) | Maharashtra State Board | 2009',
    ].join('\n'),
    nowIso(),
  );
}

const existingSettings = db.prepare('SELECT id FROM integration_settings WHERE id = 1').get();
if (!existingSettings) {
  db.prepare(`
    INSERT INTO integration_settings (
      id, min_match_score_notify, whatsapp_opt_in, whatsapp_recipient_phone,
      whatsapp_template_new_match, whatsapp_template_approval, whatsapp_template_prep,
      whatsapp_template_status, whatsapp_template_lang, schedule_enabled,
      schedule_interval_minutes, last_scheduled_run_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    1,
    80,
    0,
    '+919561843630',
    'prarts_new_job_match',
    'prarts_job_approval_needed',
    'prarts_application_ready',
    'prarts_application_status',
    'en',
    0,
    60,
    '',
    nowIso(),
  );
}

// Seed default permitted public feeds if no sources exist yet (never scrapes LinkedIn/Naukri)
const sourceCount = db.prepare('SELECT COUNT(*) AS cnt FROM discovery_sources').get() as { cnt: number };
if (sourceCount.cnt === 0) {
  const ts = nowIso();
  const insertSource = db.prepare(`
    INSERT INTO discovery_sources (name, source_type, source_platform, endpoint_url, config_json, enabled, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  insertSource.run(
    'Remotive Design Jobs (Public API)',
    'remotive_api',
    'Public Feed / API',
    'https://remotive.com/api/remote-jobs?category=design&limit=25',
    JSON.stringify({ category: 'design', limit: 25 }),
    1,
    ts,
  );
  insertSource.run(
    'Arbeitnow Design & Creative Feed (Public API)',
    'arbeitnow_api',
    'Public Feed / API',
    'https://www.arbeitnow.com/api/job-board-api',
    JSON.stringify({ filterKeywords: ['design', 'ui', 'ux', 'graphic', 'visual', 'brand', 'presentation'] }),
    1,
    ts,
  );
  insertSource.run(
    'LinkedIn Job Alert Email Ingestion',
    'email_alert_webhook',
    'LinkedIn Alert',
    '/api/job-assistant/ingest/email-alert',
    JSON.stringify({ notes: 'Receives forwarded LinkedIn Job Alert emails via webhook or pasted email text in Settings.' }),
    1,
    ts,
  );
  insertSource.run(
    'Naukri Job Alert Email Ingestion',
    'email_alert_webhook',
    'Naukri Alert',
    '/api/job-assistant/ingest/email-alert',
    JSON.stringify({ notes: 'Receives forwarded Naukri Job Alert emails via webhook or pasted email text in Settings.' }),
    1,
    ts,
  );
}

export function getProfile(): ProfileRecord {
  const row = db.prepare('SELECT * FROM profile WHERE id = 1').get() as Record<string, unknown>;
  return {
    full_name: String(row.full_name),
    headline: String(row.headline),
    email: String(row.email),
    phone: String(row.phone),
    location: String(row.location),
    portfolio_url: String(row.portfolio_url),
    linkedin_url: String(row.linkedin_url),
    behance_url: String(row.behance_url),
    years_experience: Number(row.years_experience),
    target_roles: safeJsonArray(String(row.target_roles_json)),
    skills: safeJsonArray(String(row.skills_json)),
    tools: safeJsonArray(String(row.tools_json)),
    preferred_locations: safeJsonArray(String(row.preferred_locations_json)),
    work_modes: safeJsonArray(String(row.work_modes_json)),
    salary_expectation: String(row.salary_expectation),
    resume_versions: safeJsonValue(String(row.resume_versions_json), []),
    experience_summary: String(row.experience_summary),
    education_summary: String(row.education_summary),
    updated_at: String(row.updated_at),
  };
}

export function safeJsonArray(raw: string): string[] {
  const val = safeJsonValue<unknown>(raw, []);
  return Array.isArray(val) ? val.map((v) => String(v)) : [];
}

export function safeJsonValue<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
