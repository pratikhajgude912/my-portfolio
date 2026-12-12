import { count, eq, sql } from 'drizzle-orm';
import { db as drizzleDb, pool } from '../src/db/index.ts';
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
import { importFromSqliteIfPresent } from './migrate-sqlite.ts';

export const db = drizzleDb;
export { pool };

export const DEFAULT_HIGH_MATCH_THRESHOLD = 90;
export const DEFAULT_SCHEDULER_INTERVAL_MINUTES = 120;

export const SOURCE_CATEGORIES = [
  'LinkedIn',
  'Naukri',
  'Company Careers',
  'Public Feeds',
  'Manual Entries',
] as const;

export type SourceCategory = (typeof SOURCE_CATEGORIES)[number];

export const REGION_BUCKETS = [
  'India',
  'International Remote (India Eligible)',
  'Outside India / Restricted',
  'Unclassified',
] as const;

export type RegionBucket = (typeof REGION_BUCKETS)[number];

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

export const DEFAULT_TARGET_ROLES = [
  'Graphic Designer',
  'Creative Designer',
  'Visual Designer',
  'UI/UX Designer',
  'Presentation Designer',
  'PowerPoint Designer',
];

export const DEFAULT_PREFERRED_LOCATIONS = [
  'India (Primary)',
  'Pune',
  'Mumbai',
  'Bengaluru',
  'Delhi NCR',
  'Hyderabad',
  'International Remote (India Applicants Accepted)',
];

export interface SeedDiscoverySourceInput {
  name: string;
  sourceType: string;
  sourcePlatform: string;
  endpointUrl: string;
  configJson: string;
  enabled: number;
}

export const PHASE_1_DISCOVERY_SOURCES: ReadonlyArray<SeedDiscoverySourceInput> = [
  {
    name: 'Ethos Life Greenhouse',
    sourceType: 'greenhouse_api',
    sourcePlatform: 'Company Careers',
    endpointUrl: 'https://boards-api.greenhouse.io/v1/boards/ethoslife/jobs?content=true',
    configJson: JSON.stringify({
      priority: 3,
      phase: 1,
      boardToken: 'ethoslife',
      companyName: 'Ethos Life',
      careerUrl: 'https://www.ethos.com/careers/',
    }),
    enabled: 1,
  },
  {
    name: 'Razorpay Greenhouse',
    sourceType: 'greenhouse_api',
    sourcePlatform: 'Company Careers',
    endpointUrl: 'https://boards-api.greenhouse.io/v1/boards/razorpaysoftwareprivatelimited/jobs?content=true',
    configJson: JSON.stringify({
      priority: 3,
      phase: 1,
      boardToken: 'razorpaysoftwareprivatelimited',
      companyName: 'Razorpay',
      careerUrl: 'https://razorpay.com/careers/',
    }),
    enabled: 1,
  },
  {
    name: 'Inizio Greenhouse',
    sourceType: 'greenhouse_api',
    sourcePlatform: 'Company Careers',
    endpointUrl: 'https://boards-api.greenhouse.io/v1/boards/inizio/jobs?content=true',
    configJson: JSON.stringify({
      priority: 3,
      phase: 1,
      boardToken: 'inizio',
      companyName: 'Inizio',
      careerUrl: 'https://inizio.com/our-businesses/medical/careers/',
    }),
    enabled: 1,
  },
  {
    name: 'Zeta Global Greenhouse',
    sourceType: 'greenhouse_api',
    sourcePlatform: 'Company Careers',
    endpointUrl: 'https://boards-api.greenhouse.io/v1/boards/zetaglobal/jobs?content=true',
    configJson: JSON.stringify({
      priority: 3,
      phase: 1,
      boardToken: 'zetaglobal',
      companyName: 'Zeta Global',
      careerUrl: 'https://www.zetaglobal.com/about/life-at-zeta/',
    }),
    enabled: 1,
  },
  {
    name: 'Paytm Lever',
    sourceType: 'lever_api',
    sourcePlatform: 'Company Careers',
    endpointUrl: 'https://api.lever.co/v0/postings/paytm?mode=json',
    configJson: JSON.stringify({
      priority: 3,
      phase: 1,
      leverSlug: 'paytm',
      companyName: 'Paytm',
      careerUrl: 'https://paytm.com/careers',
    }),
    enabled: 1,
  },
  {
    name: 'Mindtickle Lever',
    sourceType: 'lever_api',
    sourcePlatform: 'Company Careers',
    endpointUrl: 'https://api.lever.co/v0/postings/mindtickle?mode=json',
    configJson: JSON.stringify({
      priority: 3,
      phase: 1,
      leverSlug: 'mindtickle',
      companyName: 'Mindtickle',
      careerUrl: 'https://www.mindtickle.com/company/careers/',
    }),
    enabled: 1,
  },
  {
    name: 'Meesho Lever',
    sourceType: 'lever_api',
    sourcePlatform: 'Company Careers',
    endpointUrl: 'https://api.lever.co/v0/postings/meesho?mode=json',
    configJson: JSON.stringify({
      priority: 3,
      phase: 1,
      leverSlug: 'meesho',
      companyName: 'Meesho',
      careerUrl: 'https://www.meesho.io/jobs',
    }),
    enabled: 1,
  },
];

function normalizeSourceEndpointForDedupe(endpointUrl: string): string {
  return (endpointUrl || '').trim().toLowerCase().replace(/\/+$/, '');
}

export function findMissingPhase1Sources(existingEndpoints: string[]): SeedDiscoverySourceInput[] {
  const existingSet = new Set(existingEndpoints.map(normalizeSourceEndpointForDedupe).filter(Boolean));
  return PHASE_1_DISCOVERY_SOURCES.filter(
    (src) => !existingSet.has(normalizeSourceEndpointForDedupe(src.endpointUrl)),
  );
}

export const PHASE_1_SEED_ADVISORY_LOCK_ID = 95608;

export async function seedPhase1SourcesInTransaction(
  tx: Pick<typeof drizzleDb, 'execute' | 'select' | 'insert'>,
  ts = nowIso(),
): Promise<number> {
  // Serialize Phase 1 seeding across concurrent Cloud Run instances with a transaction-level advisory lock.
  // PostgreSQL automatically releases pg_advisory_xact_lock when the transaction commits or rolls back (including errors).
  await tx.execute(sql`SELECT pg_advisory_xact_lock(CAST(${PHASE_1_SEED_ADVISORY_LOCK_ID} AS bigint))`);

  const currentSources = await tx
    .select({ endpointUrl: discoverySources.endpointUrl })
    .from(discoverySources);
  const missingPhase1 = findMissingPhase1Sources(currentSources.map((s) => s.endpointUrl));
  if (missingPhase1.length === 0) {
    return 0;
  }

  await tx.insert(discoverySources).values(
    missingPhase1.map((src) => ({
      ...src,
      createdAt: ts,
    })),
  );
  return missingPhase1.length;
}

let initPromise: Promise<void> | null = null;

export async function ensureInitialized(): Promise<void> {
  if (!initPromise) {
    initPromise = (async () => {
      try {
        await drizzleDb.transaction(async (tx) => {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(CAST(${PHASE_1_SEED_ADVISORY_LOCK_ID} AS bigint))`);
          const ts = nowIso();

          const existingProfiles = await tx
            .select({
              id: profile.id,
              targetRolesJson: profile.targetRolesJson,
              preferredLocationsJson: profile.preferredLocationsJson,
            })
            .from(profile)
            .where(eq(profile.id, 1))
            .limit(1);

          if (existingProfiles.length === 0) {
            await tx
              .insert(profile)
              .values({
                id: 1,
                fullName: 'Pratik Hajgude',
                headline: 'Multidisciplinary Creative Designer | Visual Communication, UI/UX & Presentation Design',
                email: 'pratikhajgude912@gmail.com',
                phone: '+91 95618 43630',
                location: 'Solapur, Maharashtra, India',
                portfolioUrl: 'https://prarts-design-07.ai.studio/',
                linkedinUrl: 'https://www.linkedin.com/in/pratik-hajgude-447226114/',
                behanceUrl: 'https://www.behance.net/pratik08',
                yearsExperience: 8,
                targetRolesJson: JSON.stringify(DEFAULT_TARGET_ROLES),
                skillsJson: JSON.stringify([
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
                toolsJson: JSON.stringify([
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
                preferredLocationsJson: JSON.stringify(DEFAULT_PREFERRED_LOCATIONS),
                workModesJson: JSON.stringify(['Hybrid', 'Remote', 'On-site']),
                salaryExpectation: 'Open to discussion (update in Settings)',
                resumeVersionsJson: JSON.stringify([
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
                    focus: 'Presentation Designer, PowerPoint Designer, Consulting Decks & Research Reports (ICR, SkyQuest, Quince)',
                    fileRef: 'PRARTS Portfolio + Executive Deck Emphasis',
                  },
                ]),
                experienceSummary: [
                  'Creative Designer | Chittlesoft Solutions, Pune | Mar 2025 - Present: Deliver corporate slide decks, analytical reports, marketing graphics, and brand-aligned UI/UX touchpoints; integrate AI-assisted creative workflows.',
                  'Graphics Team Lead | SkyQuest, Ahmedabad | Aug 2024 - Feb 2025: Oversaw visual quality and brand consistency across syndicated publications, client decks, and digital product UI.',
                  'Graphics Team Lead | Quince Market Insights, Pune | Aug 2021 - Jul 2024: Standardized report templates, executive slide systems, brand assets, custom illustrations, and user-centered digital interfaces.',
                  'Senior Graphics Designer | Market Research Future, Pune | Feb 2021 - Jul 2021: Partnered with analysts and marketing specialists on rapid-turnaround data charts, sales decks, and PDF reports.',
                  'Senior Graphics Designer | Contrive Datum Insights, Pune | Jan 2020 - Dec 2020: Created modular B2B PowerPoint templates and executive infographics engineered for clear insight scanning.',
                  'Senior Graphics Designer | Databridge Market Research, Pune | Mar 2018 - Dec 2019: Designed bespoke editorial illustrations, print collateral, and digital campaign visuals.',
                  'Graphics Designer | Allied Analytics LLP, Pune | Oct 2016 - Feb 2018: Built analytical data charts, formatted long-form research reports, and assembled client presentation slides.',
                ].join('\n'),
                educationSummary: [
                  'User Experience Design (UX Design) | LearnVern Pvt Ltd | Jan 2025 - Mar 2025',
                  'B.A. 3rd Year (Appeared) | Tilak University, Pune | 2016',
                  'Graphics & Web Design | Arena Multimedia, Pune | 2014 - 2015',
                  'H.S.C. (Higher Secondary Certificate) | Pune Board | 2011 - 2012',
                  'S.S.C. (Secondary School Certificate) | Pune Board | 2009 - 2010',
                  'Drawing Examination (B Grade) | Maharashtra State Board | 2009',
                ].join('\n'),
                updatedAt: ts,
              })
              .onConflictDoNothing();
          }

          const existingSettings = await tx
            .select({ id: integrationSettings.id })
            .from(integrationSettings)
            .where(eq(integrationSettings.id, 1))
            .limit(1);

          if (existingSettings.length === 0) {
            const nextRunIso = new Date(Date.now() + DEFAULT_SCHEDULER_INTERVAL_MINUTES * 60 * 1000).toISOString();
            await tx
              .insert(integrationSettings)
              .values({
                id: 1,
                minMatchScoreNotify: DEFAULT_HIGH_MATCH_THRESHOLD,
                whatsappOptIn: 0,
                whatsappRecipientPhone: '',
                whatsappTemplateNewMatch: 'prarts_new_job_match',
                whatsappTemplateApproval: 'prarts_job_approval_needed',
                whatsappTemplatePrep: 'prarts_application_ready',
                whatsappTemplateStatus: 'prarts_application_status',
                whatsappTemplateLang: 'en',
                scheduleEnabled: 1,
                scheduleIntervalMinutes: DEFAULT_SCHEDULER_INTERVAL_MINUTES,
                lastScheduledRunAt: '',
                nextScheduledRunAt: nextRunIso,
                updatedAt: ts,
              })
              .onConflictDoNothing();
          }

          const [{ value: sourceCount }] = await tx.select({ value: count() }).from(discoverySources);
          if (Number(sourceCount) === 0) {
            await tx.insert(discoverySources).values([
              {
                name: 'Priority 1: LinkedIn Job Alert Emails',
                sourceType: 'email_alert_webhook',
                sourcePlatform: 'LinkedIn',
                endpointUrl: '/api/job-assistant/ingest/email-alert-webhook',
                configJson: JSON.stringify({
                  priority: 1,
                  notes: 'Receives genuine forwarded LinkedIn Job Alert emails via authenticated webhook or dashboard import.',
                }),
                enabled: 1,
                createdAt: ts,
              },
              {
                name: 'Priority 2: Naukri.com Job Alert Emails',
                sourceType: 'email_alert_webhook',
                sourcePlatform: 'Naukri',
                endpointUrl: '/api/job-assistant/ingest/email-alert-webhook',
                configJson: JSON.stringify({
                  priority: 2,
                  notes: 'Receives genuine forwarded Naukri.com Job Alert emails via authenticated webhook or dashboard import.',
                }),
                enabled: 1,
                createdAt: ts,
              },
              {
                name: 'Priority 4: Remotive Design Jobs (Public API)',
                sourceType: 'remotive_api',
                sourcePlatform: 'Public Feeds',
                endpointUrl: 'https://remotive.com/api/remote-jobs?category=design&limit=25',
                configJson: JSON.stringify({ priority: 4, category: 'design', limit: 25 }),
                enabled: 1,
                createdAt: ts,
              },
              {
                name: 'Priority 4: Arbeitnow Design & Creative Feed (Public API)',
                sourceType: 'arbeitnow_api',
                sourcePlatform: 'Public Feeds',
                endpointUrl: 'https://www.arbeitnow.com/api/job-board-api',
                configJson: JSON.stringify({
                  priority: 4,
                  filterKeywords: ['design', 'ui', 'ux', 'graphic', 'visual', 'brand', 'presentation', 'powerpoint'],
                }),
                enabled: 1,
                createdAt: ts,
              },
            ]);
          }

          // Non-destructive, idempotent import from legacy SQLite file if present on disk
          await importFromSqliteIfPresent(tx);

          // Idempotently ensure the approved Phase 1 Greenhouse/Lever sources exist under the advisory lock
          await seedPhase1SourcesInTransaction(tx, ts);
        });
      } catch (error) {
        initPromise = null;
        console.error('Database initialization failed:', error);
        throw new Error('Database initialization failed. Please try again later.', { cause: error });
      }
    })();
  }
  return initPromise;
}

export async function getProfile(): Promise<ProfileRecord> {
  await ensureInitialized();
  try {
    const rows = await drizzleDb.select().from(profile).where(eq(profile.id, 1)).limit(1);
    const row = rows[0];
    if (!row) {
      throw new Error('Owner profile record not found.');
    }
    return {
      full_name: row.fullName,
      headline: row.headline,
      email: row.email,
      phone: row.phone,
      location: row.location,
      portfolio_url: row.portfolioUrl,
      linkedin_url: row.linkedinUrl,
      behance_url: row.behanceUrl,
      years_experience: Number(row.yearsExperience),
      target_roles: safeJsonArray(row.targetRolesJson),
      skills: safeJsonArray(row.skillsJson),
      tools: safeJsonArray(row.toolsJson),
      preferred_locations: safeJsonArray(row.preferredLocationsJson),
      work_modes: safeJsonArray(row.workModesJson),
      salary_expectation: row.salaryExpectation,
      resume_versions: safeJsonValue(row.resumeVersionsJson, []),
      experience_summary: row.experienceSummary,
      education_summary: row.educationSummary,
      updated_at: row.updatedAt,
    };
  } catch (error) {
    console.error('Failed to read profile from database:', error);
    throw new Error('Database query failed. Please try again later.', { cause: error });
  }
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

export async function recordAuditLog(params: {
  eventType: string;
  jobId?: number | null;
  applicationId?: number | null;
  actor?: 'system' | 'owner' | 'webhook' | 'scheduler';
  summary: string;
  details?: Record<string, unknown>;
}): Promise<void> {
  try {
    await drizzleDb.insert(auditLogs).values({
      eventType: params.eventType,
      jobId: params.jobId ?? null,
      applicationId: params.applicationId ?? null,
      actor: params.actor || 'system',
      summary: params.summary.slice(0, 500),
      detailsJson: JSON.stringify(params.details || {}).slice(0, 4000),
      createdAt: nowIso(),
    });
  } catch (error) {
    console.error('Non-blocking audit log write failed:', error);
  }
}

export {
  applications,
  auditLogs,
  authConfig,
  discoverySources,
  integrationSettings,
  jobs,
  notificationLogs,
  profile,
  schedulerLogs,
};
