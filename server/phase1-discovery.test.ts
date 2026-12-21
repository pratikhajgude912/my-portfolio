import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import type { ClientRequest, IncomingMessage } from 'node:http';
import https from 'node:https';
import { afterEach, describe, it, mock } from 'node:test';
import vm from 'node:vm';
import express from 'express';
import { GMAIL_BATCH_APPS_SCRIPT_TEMPLATE } from '../src/job-assistant/gmailAppsScript.ts';
import {
  clearGeminiQuotaCooldown,
  clearGeminiQuotaCooldownInTransaction,
  createGeminiCallBudget,
  evaluateIndiaJobLocation,
  fetchFromPermittedSource,
  GEMINI_CONTROL_ADVISORY_LOCK_ID,
  GEMINI_COOLDOWN_CLEARED_EVENT,
  GEMINI_COOLDOWN_SET_EVENT,
  GEMINI_LEASE_ACQUIRED_EVENT,
  GEMINI_LEASE_RELEASED_EVENT,
  getActiveGeminiCooldown,
  ingestEmailBatchWithBudget,
  ingestEmailCandidatesWithBudget,
  isBacklogJobEligibleForAiScoring,
  isRelevantDesignTitle,
  MAX_AI_SCORED_JOBS_PER_EMAIL_BATCH,
  MAX_GEMINI_CALLS_PER_EMAIL_BATCH,
  parseEmailAlertContent,
  recordGeminiQuotaCooldown,
  recordGeminiQuotaCooldownInTransaction,
  releaseGeminiLeaseInTransaction,
  sanitizeAiErrorMessage,
  scoreSavedJobWithGemini,
  storeCandidateAndMatch,
  tryAcquireGeminiLeaseInTransaction,
  classifySourceCategory,
  type DiscoveredCandidate,
  type EligibleBacklogJob,
  type GeminiCooldownState,
} from './discovery.ts';
import {
  db,
  findMissingPhase1Sources,
  PHASE_1_DISCOVERY_SOURCES,
  PHASE_1_SEED_ADVISORY_LOCK_ID,
  seedPhase1SourcesInTransaction,
} from './db.ts';
import { createWebhookRateLimiter } from './rate-limit.ts';
import { createEmailAlertWebhookRouter, MAX_EMAILS_PER_WEBHOOK_BATCH } from './email-webhook.ts';
import {
  isGeminiQuotaOrKeyError,
  MAX_AI_SCORED_JOBS_PER_RUN,
  runDiscoveryAndMatchingCycle,
} from './scheduler.ts';
import { buildDedupeKey, normalizeJobUrl } from './security.ts';

type MockIncomingResponse = IncomingMessage & {
  statusCode: number;
  headers: Record<string, string>;
  destroyed: boolean;
  resume: () => MockIncomingResponse;
  destroy: () => MockIncomingResponse;
};

type MockClientRequest = ClientRequest & {
  destroyed: boolean;
  end: () => MockClientRequest;
  destroy: (err?: Error) => MockClientRequest;
};

function mockOutboundHttp(bodyByHostAndPath: (hostname: string, path: string) => string) {
  mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }] as unknown as never);
  mock.method(https, 'request', ((opts: https.RequestOptions, cb?: (res: IncomingMessage) => void) => {
    const req = new EventEmitter() as MockClientRequest;
    req.destroyed = false;
    req.destroy = (err?: Error) => {
      req.destroyed = true;
      if (err) req.emit('error', err);
      return req;
    };
    req.end = () => {
      const body = bodyByHostAndPath(String(opts.hostname || ''), String(opts.path || ''));
      const res = new EventEmitter() as MockIncomingResponse;
      res.statusCode = 200;
      res.headers = { 'content-type': 'application/json' };
      res.destroyed = false;
      res.resume = () => res;
      res.destroy = () => {
        res.destroyed = true;
        return res;
      };
      queueMicrotask(() => {
        if (res.destroyed) return;
        res.emit('data', Buffer.from(body));
        if (!res.destroyed) res.emit('end');
      });
      cb?.(res);
      return req;
    };
    return req;
  }) as unknown as typeof https.request);
}

function makeCandidate(idx: number, company = 'Ethos Life'): DiscoveredCandidate {
  return {
    externalId: `job-${idx}`,
    companyName: company,
    title: `Senior Graphic Designer ${idx}`,
    jobUrl: `https://job-boards.greenhouse.io/ethoslife/jobs/${idx}`,
    location: 'Bengaluru, India',
    workMode: 'Hybrid',
    salaryInfo: '',
    experienceRequired: '5+ years',
    postedAt: '2026-12-12T00:00:00Z',
    expiresAt: '',
    descriptionText: 'Senior Graphic Designer based in Bengaluru, India.',
    sourceName: 'Ethos Life Greenhouse',
    sourceCategory: 'Company Careers',
    sourcePriority: 3,
    sourceId: 10,
    structuredLocation: 'Bengaluru, India',
    structuredRemote: false,
  };
}

afterEach(() => {
  mock.restoreAll();
});

describe('Phase 1 Discovery Source Configuration', () => {
  it('defines exactly the seven approved Greenhouse and Lever sources with valid endpoints and Priority 3', () => {
    assert.equal(PHASE_1_DISCOVERY_SOURCES.length, 7);

    const greenhouse = PHASE_1_DISCOVERY_SOURCES.filter((s) => s.sourceType === 'greenhouse_api');
    const lever = PHASE_1_DISCOVERY_SOURCES.filter((s) => s.sourceType === 'lever_api');
    assert.equal(greenhouse.length, 4);
    assert.equal(lever.length, 3);

    assert.deepEqual(
      greenhouse.map((s) => s.endpointUrl),
      [
        'https://boards-api.greenhouse.io/v1/boards/ethoslife/jobs?content=true',
        'https://boards-api.greenhouse.io/v1/boards/razorpaysoftwareprivatelimited/jobs?content=true',
        'https://boards-api.greenhouse.io/v1/boards/inizio/jobs?content=true',
        'https://boards-api.greenhouse.io/v1/boards/zetaglobal/jobs?content=true',
      ],
    );

    assert.deepEqual(
      lever.map((s) => s.endpointUrl),
      [
        'https://api.lever.co/v0/postings/paytm?mode=json',
        'https://api.lever.co/v0/postings/mindtickle?mode=json',
        'https://api.lever.co/v0/postings/meesho?mode=json',
      ],
    );

    for (const src of PHASE_1_DISCOVERY_SOURCES) {
      assert.equal(src.sourcePlatform, 'Company Careers');
      assert.equal(src.enabled, 1);
      const parsedCfg = JSON.parse(src.configJson) as { priority?: number; companyName?: string };
      assert.equal(parsedCfg.priority, 3);
      assert.ok(parsedCfg.companyName && parsedCfg.companyName.length > 0);
      assert.deepEqual(classifySourceCategory(src.name, src.endpointUrl, src.sourceType), {
        category: 'Company Careers',
        priority: 3,
      });
    }
  });

  it('seeds missing Phase 1 sources idempotently without duplicating existing entries', () => {
    const existingBaseline = [
      '/api/job-assistant/ingest/email-alert-webhook',
      'https://remotive.com/api/remote-jobs?category=design&limit=25',
      'https://www.arbeitnow.com/api/job-board-api',
      'HTTPS://BOARDS-API.GREENHOUSE.IO/V1/BOARDS/ETHOSLIFE/JOBS?CONTENT=TRUE/',
      'https://api.lever.co/v0/postings/paytm?mode=json',
    ];

    const missing = findMissingPhase1Sources(existingBaseline);
    assert.equal(missing.length, 5);
    assert.ok(!missing.some((m) => m.name === 'Ethos Life Greenhouse'));
    assert.ok(!missing.some((m) => m.name === 'Paytm Lever'));

    const allPresent = findMissingPhase1Sources(PHASE_1_DISCOVERY_SOURCES.map((s) => s.endpointUrl));
    assert.equal(allPresent.length, 0);
  });

  it('fetches, filters India-only design roles, and preserves clean company names across all 7 sources', async () => {
    mockOutboundHttp((_host, path) => {
      if (path.includes('/boards/ethoslife/')) {
        return JSON.stringify({
          jobs: [
            {
              id: 101,
              title: 'Senior Graphic Designer',
              absolute_url: 'https://job-boards.greenhouse.io/ethoslife/jobs/101',
              location: { name: 'Bangalore, India' },
              content: '<p>Brand & performance creative.</p>',
            },
            {
              id: 102,
              title: 'Director of Product Design',
              absolute_url: 'https://job-boards.greenhouse.io/ethoslife/jobs/102',
              location: { name: 'Remote US' },
              content: '<p>US-only remote product leadership. Works with teams in India.</p>',
            },
          ],
        });
      }
      if (path.includes('/boards/razorpaysoftwareprivatelimited/')) {
        return JSON.stringify({
          jobs: [
            {
              id: 201,
              title: 'Lead Communication Designer',
              absolute_url: 'https://job-boards.greenhouse.io/razorpaysoftwareprivatelimited/jobs/201',
              location: { name: 'Bengaluru' },
              content: '<p>Lead visual communication across Razorpay.</p>',
            },
          ],
        });
      }
      if (path.includes('/boards/inizio/')) {
        return JSON.stringify({
          jobs: [
            {
              id: 301,
              title: 'Designer',
              absolute_url: 'https://job-boards.greenhouse.io/inizio/jobs/301',
              location: { name: 'Gurugram, India' },
              offices: [{ name: 'Inizio Ignite - Gurugram' }],
              content: '<p>PowerPoint and pitch deck design studio.</p>',
            },
            {
              id: 302,
              title: 'Join Our Talent Community',
              absolute_url: 'https://job-boards.greenhouse.io/inizio/jobs/302',
              location: { name: 'London, United Kingdom; United States - Remote' },
              content: '<p>Talent community</p>',
            },
          ],
        });
      }
      if (path.includes('/boards/zetaglobal/')) {
        return JSON.stringify({
          jobs: [
            {
              id: 401,
              title: 'Sr. Graphic Designer',
              absolute_url: 'https://job-boards.greenhouse.io/zetaglobal/jobs/401',
              location: { name: 'Hyderabad, Telangana, India' },
              content: '<p>Digital campaign design.</p>',
            },
            {
              id: 402,
              title: 'Senior Art Director',
              absolute_url: 'https://job-boards.greenhouse.io/zetaglobal/jobs/402',
              location: { name: 'New York, NY' },
              content: '<p>Works with global teams including India.</p>',
            },
          ],
        });
      }
      if (path.includes('/postings/paytm')) {
        return JSON.stringify([
          {
            id: 'p1',
            text: 'Graphic Designer',
            hostedUrl: 'https://jobs.lever.co/paytm/p1',
            workplaceType: 'onsite',
            categories: { location: 'Noida, Uttar Pradesh', allLocations: ['Noida, Uttar Pradesh'] },
            descriptionPlain: 'Creative & marketing design in Noida.',
          },
          {
            id: 'p2',
            text: 'Social Media Escalations (Support) - Team Lead',
            hostedUrl: 'https://jobs.lever.co/paytm/p2',
            workplaceType: 'onsite',
            categories: { location: 'Bengaluru, Karnataka', allLocations: ['Bengaluru, Karnataka'] },
            descriptionPlain: 'Customer support escalations.',
          },
        ]);
      }
      if (path.includes('/postings/mindtickle')) {
        return JSON.stringify([
          {
            id: 'mt1',
            text: 'Lead Product Designer',
            hostedUrl: 'https://jobs.lever.co/mindtickle/mt1',
            workplaceType: 'onsite',
            categories: { location: 'Bengaluru, Karnataka', allLocations: ['Bengaluru, Karnataka', 'Pune, Maharashtra'] },
            descriptionPlain: 'Enterprise SaaS product design.',
          },
        ]);
      }
      if (path.includes('/postings/meesho')) {
        return JSON.stringify([
          {
            id: 'm1',
            text: 'Manager - Branding',
            hostedUrl: 'https://jobs.lever.co/meesho/m1',
            workplaceType: 'onsite',
            categories: { location: 'Bangalore, Karnataka', allLocations: ['Bangalore, Karnataka'] },
            descriptionPlain: 'Brand identity systems and visual campaigns.',
          },
          {
            id: 'm2',
            text: 'Senior Visual Designer',
            hostedUrl: 'https://jobs.lever.co/meesho/m2',
            workplaceType: 'onsite',
            categories: { location: 'Bangalore, Karnataka', allLocations: ['Bangalore, Karnataka'] },
            descriptionPlain: 'Visual design across Meesho.',
          },
        ]);
      }
      return '[]';
    });

    const expectedByEndpoint: Record<string, { company: string; titles: string[] }> = {
      'https://boards-api.greenhouse.io/v1/boards/ethoslife/jobs?content=true': {
        company: 'Ethos Life',
        titles: ['Senior Graphic Designer'],
      },
      'https://boards-api.greenhouse.io/v1/boards/razorpaysoftwareprivatelimited/jobs?content=true': {
        company: 'Razorpay',
        titles: ['Lead Communication Designer'],
      },
      'https://boards-api.greenhouse.io/v1/boards/inizio/jobs?content=true': {
        company: 'Inizio',
        titles: ['Designer'],
      },
      'https://boards-api.greenhouse.io/v1/boards/zetaglobal/jobs?content=true': {
        company: 'Zeta Global',
        titles: ['Sr. Graphic Designer'],
      },
      'https://api.lever.co/v0/postings/paytm?mode=json': {
        company: 'Paytm',
        titles: ['Graphic Designer'],
      },
      'https://api.lever.co/v0/postings/mindtickle?mode=json': {
        company: 'Mindtickle',
        titles: ['Lead Product Designer'],
      },
      'https://api.lever.co/v0/postings/meesho?mode=json': {
        company: 'Meesho',
        titles: ['Manager - Branding', 'Senior Visual Designer'],
      },
    };

    for (let i = 0; i < PHASE_1_DISCOVERY_SOURCES.length; i++) {
      const src = PHASE_1_DISCOVERY_SOURCES[i];
      const result = await fetchFromPermittedSource({
        id: 100 + i,
        name: src.name,
        sourceType: src.sourceType,
        endpointUrl: src.endpointUrl,
        configJson: src.configJson,
      });
      assert.equal(result.error, undefined, `Unexpected error for ${src.name}: ${result.error}`);
      const expected = expectedByEndpoint[src.endpointUrl];
      assert.deepEqual(
        result.candidates.map((c) => c.title),
        expected.titles,
      );
      for (const c of result.candidates) {
        assert.equal(c.companyName, expected.company);
        assert.equal(c.sourcePriority, 3);
      }
    }
  });
});

describe('Job Relevance & Word-Boundary Matching', () => {
  it('matches all target design roles and creative leadership roles', () => {
    const validTitles = [
      'Graphic Designer',
      'Senior Graphic Designer',
      'Sr. Graphic Designer',
      'Web Graphic Designer',
      'Creative Designer',
      'Visual Designer',
      'Senior Visual Designer',
      'Visual Communication Designer',
      'Communication Designer',
      'Lead Communication Designer',
      'Brand Designer',
      'Brand Identity Designer',
      'Manager - Branding',
      'Presentation Designer',
      'PowerPoint Designer',
      'PowerPoint Specialist',
      'UI/UX Designer',
      'UX/UI Designer',
      'UI Designer',
      'Senior UX Designer',
      'Product Designer',
      'Lead Product Designer',
      'Graphics Team Lead',
      'Creative Director',
      'Art Director',
      'Head of Design',
      'Design Manager',
      'Designer',
      'Creative Illustrator',
    ];
    for (const title of validTitles) {
      assert.equal(isRelevantDesignTitle(title), true, `Expected "${title}" to be accepted`);
    }
  });

  it('rejects unrelated roles caused by substring matches and enforces word boundaries for UI/UX', () => {
    const irrelevantTitles = [
      'Senior Assigned Support Engineer-(Designated / Premier Support)',
      'Build Engineer',
      'Equity Reporting Analyst',
      'Executive Assistant',
      'Customer Success Manager',
      'Linux Systems Administrator',
      'ASIC Design Verification Engineer',
      'Physical Design Engineer',
      'PCB Design Engineer',
      'CAD Designer',
      'Interior Designer',
      'Fashion Designer',
      'Director of Engineering',
      'Brand Reputation Associate',
      'Lead Design Engineer',
      'Senior Instructional Designer',
    ];
    const keywordTestRejection = [
      'Senior Assigned Support Engineer-(Designated / Premier Support)',
      'Build Engineer',
      'Equity Reporting Analyst',
      'Executive Assistant',
      'Customer Success Manager',
      'Linux Systems Administrator',
      'ASIC Design Verification Engineer',
      'Physical Design Engineer',
      'PCB Design Engineer',
      'CAD Designer',
      'Interior Designer',
      'Fashion Designer',
      'Director of Engineering',
      'Lead Design Engineer',
      'Senior Instructional Designer',
    ];
    for (const title of irrelevantTitles) {
      assert.equal(isRelevantDesignTitle(title), false, `Expected "${title}" to be rejected`);
    }
    for (const title of keywordTestRejection) {
      assert.equal(
        isRelevantDesignTitle(title, ['design', 'ui', 'ux', 'graphic', 'visual', 'brand', 'presentation', 'powerpoint']),
        false,
        `Expected "${title}" to be rejected under Arbeitnow filterKeywords too`,
      );
    }

    assert.equal(
      isRelevantDesignTitle('UI/UX Designer', ['design', 'ui', 'ux']),
      true,
    );
  });
});

describe('Duplicate Detection & Application Record Protection', () => {
  it('normalizes tracking query parameters and builds stable dedupe keys', () => {
    const a = normalizeJobUrl('https://jobs.lever.co/meesho/abc?utm_source=linkedin&trk=123#apply');
    const b = normalizeJobUrl('https://jobs.lever.co/meesho/abc/');
    assert.equal(a, 'https://jobs.lever.co/meesho/abc');
    assert.equal(a, b);
    assert.equal(
      buildDedupeKey('Meesho', 'Senior Visual Designer', a),
      buildDedupeKey('Meesho!', 'Senior Visual Designer', b),
    );
  });

  it('skips existing duplicate jobs before Gemini scoring or modifying application records', async () => {
    let txCalls = 0;
    mock.method(db, 'transaction', (async (fn: (tx: unknown) => Promise<unknown>) => {
      txCalls += 1;
      const fakeSelect = (cols?: Record<string, unknown>) => ({
        from: () => {
          const rows =
            cols && 'endpointUrl' in cols
              ? PHASE_1_DISCOVERY_SOURCES.map((s) => ({ endpointUrl: s.endpointUrl }))
              : cols && 'value' in cols
                ? [{ value: 1 }]
                : [{ id: 42 }];
          const result = Promise.resolve(rows) as Promise<typeof rows> & {
            where: () => { limit: () => Promise<typeof rows> };
          };
          result.where = () => ({
            limit: async () => [{ id: 42 }],
          });
          return result;
        },
      });
      const fakeTx = {
        execute: async () => ({ rows: [] }),
        select: fakeSelect,
        insert: () => {
          throw new Error('Must not insert into jobs or applications on duplicate');
        },
        update: () => {
          throw new Error('Must not overwrite existing records');
        },
      };
      return fn(fakeTx);
    }) as unknown as typeof db.transaction);

    const outcome = await storeCandidateAndMatch(makeCandidate(99, 'Ethos Life'), {
      runAiMatch: true,
      actor: 'scheduler',
      notifyWhatsApp: true,
    });

    assert.ok(txCalls >= 1);
    assert.equal(outcome.outcome, 'duplicate');
    assert.equal(outcome.jobId, 42);
  });
});

describe('Scheduler AI Budget, Lock & Quota Protection', () => {
  it('caps AI-scored jobs at 8 per run while saving all remaining eligible jobs as New', async () => {
    const candidates = Array.from({ length: 12 }, (_, i) => makeCandidate(i + 1));
    const aiFlags: boolean[] = [];

    const result = await runDiscoveryAndMatchingCycle('manual', {
      ensureInitialized: async () => {},
      isGeminiConfigured: () => true,
      acquireAdvisoryLock: async () => ({ acquired: true, release: async () => {} }),
      getScheduleIntervalMinutes: async () => 120,
      getEnabledSources: async () => [
        {
          id: 1,
          name: 'Ethos Life Greenhouse',
          sourceType: 'greenhouse_api',
          endpointUrl: 'https://boards-api.greenhouse.io/v1/boards/ethoslife/jobs?content=true',
          configJson: '{}',
        },
      ],
      fetchFromPermittedSource: async () => ({ candidates }),
      markSourceChecked: async () => {},
      getUnscoredIndiaBacklogJobs: async () => [],
      storeCandidateAndMatch: async (candidate, options) => {
        const runAiMatch = Boolean(options?.runAiMatch);
        aiFlags.push(runAiMatch);
        return {
          outcome: 'inserted',
          jobId: aiFlags.length,
          title: candidate.title,
          companyName: candidate.companyName,
          sourceName: candidate.sourceName,
          sourceCategory: 'Company Careers',
          regionBucket: 'India',
          matchScore: runAiMatch ? 91 : null,
          isRelevant: runAiMatch ? true : null,
          status: runAiMatch ? 'Matched' : 'New',
        };
      },
      insertSchedulerLog: async () => {},
      updateIntegrationRunTimestamps: async () => {},
      recordAuditLog: async () => {},
    });

    assert.equal(MAX_AI_SCORED_JOBS_PER_RUN, 8);
    assert.equal(result.jobsFound, 12);
    assert.equal(result.matchesCreated, 8);
    assert.equal(aiFlags.filter(Boolean).length, 8);
    assert.deepEqual(aiFlags, [true, true, true, true, true, true, true, true, false, false, false, false]);
  });

  it('does not consume AI budget for duplicate jobs', async () => {
    const candidates = Array.from({ length: 13 }, (_, i) => makeCandidate(i + 1));
    const aiRunCalls: boolean[] = [];

    const result = await runDiscoveryAndMatchingCycle('scheduled', {
      ensureInitialized: async () => {},
      isGeminiConfigured: () => true,
      acquireAdvisoryLock: async () => ({ acquired: true, release: async () => {} }),
      getScheduleIntervalMinutes: async () => 120,
      getEnabledSources: async () => [
        {
          id: 2,
          name: 'Meesho Lever',
          sourceType: 'lever_api',
          endpointUrl: 'https://api.lever.co/v0/postings/meesho?mode=json',
          configJson: '{}',
        },
      ],
      fetchFromPermittedSource: async () => ({ candidates }),
      markSourceChecked: async () => {},
      getUnscoredIndiaBacklogJobs: async () => [],
      storeCandidateAndMatch: async (candidate, options) => {
        const idx = candidates.indexOf(candidate);
        if (idx < 5) {
          return {
            outcome: 'duplicate',
            jobId: idx + 1,
            title: candidate.title,
            companyName: candidate.companyName,
            sourceName: candidate.sourceName,
            sourceCategory: 'Company Careers',
            regionBucket: 'India',
          };
        }
        const runAiMatch = Boolean(options?.runAiMatch);
        aiRunCalls.push(runAiMatch);
        return {
          outcome: 'inserted',
          jobId: idx + 1,
          title: candidate.title,
          companyName: candidate.companyName,
          sourceName: candidate.sourceName,
          sourceCategory: 'Company Careers',
          regionBucket: 'India',
          matchScore: runAiMatch ? 88 : null,
          status: runAiMatch ? 'Matched' : 'New',
        };
      },
      insertSchedulerLog: async () => {},
      updateIntegrationRunTimestamps: async () => {},
      recordAuditLog: async () => {},
    });

    assert.equal(result.duplicatesSkipped, 5);
    assert.equal(result.jobsFound, 8);
    assert.equal(result.matchesCreated, 8);
    assert.equal(aiRunCalls.filter(Boolean).length, 8);
  });

  it('saves all eligible jobs when Gemini quota is exhausted and halts further AI scoring calls in that run', async () => {
    const candidates = Array.from({ length: 6 }, (_, i) => makeCandidate(i + 1));
    const aiFlags: boolean[] = [];

    assert.equal(isGeminiQuotaOrKeyError('429 RESOURCE_EXHAUSTED: Quota exceeded for metric'), true);

    const result = await runDiscoveryAndMatchingCycle('cron', {
      ensureInitialized: async () => {},
      isGeminiConfigured: () => true,
      acquireAdvisoryLock: async () => ({ acquired: true, release: async () => {} }),
      getScheduleIntervalMinutes: async () => 120,
      getEnabledSources: async () => [
        {
          id: 3,
          name: 'Paytm Lever',
          sourceType: 'lever_api',
          endpointUrl: 'https://api.lever.co/v0/postings/paytm?mode=json',
          configJson: '{}',
        },
      ],
      fetchFromPermittedSource: async () => ({ candidates }),
      markSourceChecked: async () => {},
      getUnscoredIndiaBacklogJobs: async () => [],
      storeCandidateAndMatch: async (candidate, options) => {
        const runAiMatch = Boolean(options?.runAiMatch);
        aiFlags.push(runAiMatch);
        return {
          outcome: 'inserted',
          jobId: aiFlags.length,
          title: candidate.title,
          companyName: candidate.companyName,
          sourceName: candidate.sourceName,
          sourceCategory: 'Company Careers',
          regionBucket: 'India',
          matchScore: null,
          isRelevant: null,
          status: 'New',
          aiError: runAiMatch ? '429 RESOURCE_EXHAUSTED: Quota exceeded' : undefined,
        };
      },
      insertSchedulerLog: async () => {},
      updateIntegrationRunTimestamps: async () => {},
      recordAuditLog: async () => {},
    });

    assert.equal(result.status, 'completed');
    assert.equal(result.jobsFound, 6);
    assert.equal(result.matchesCreated, 0);
    assert.deepEqual(aiFlags, [true, false, false, false, false, false]);
    assert.match(result.summary, /AI matching paused due to Gemini quota/i);
  });

  it('skips overlapping scheduler execution when advisory lock is already held', async () => {
    let fetched = false;
    const result = await runDiscoveryAndMatchingCycle('scheduled', {
      ensureInitialized: async () => {},
      acquireAdvisoryLock: async () => ({ acquired: false, release: async () => {} }),
      getScheduleIntervalMinutes: async () => 120,
      getEnabledSources: async () => {
        fetched = true;
        return [];
      },
      insertSchedulerLog: async () => {},
    });

    assert.equal(result.status, 'skipped_overlap');
    assert.equal(fetched, false);
  });
});

function makeBacklogRow(idx: number, overrides: Partial<EligibleBacklogJob> = {}): EligibleBacklogJob {
  const createdTs = new Date(Date.UTC(2026, 11, 10, 0, idx, 0)).toISOString();
  return {
    id: idx,
    title: `Senior Graphic Designer ${idx}`,
    companyName: 'Ethos Life',
    jobUrl: `https://job-boards.greenhouse.io/ethoslife/jobs/${idx}`,
    location: 'Bengaluru, India',
    workMode: 'Hybrid',
    salaryInfo: '',
    experienceRequired: '5+ years',
    sourceName: 'Ethos Life Greenhouse',
    descriptionText: 'Senior Graphic Designer based in Bengaluru, India.',
    regionBucket: 'India',
    expiresAt: '',
    isExpired: 0,
    status: 'New',
    matchScore: null,
    createdAt: createdTs,
    ...overrides,
  };
}

describe('Automatic Unscored Backlog Processing & Combined Budget', () => {
  it('scores 8 of 13 jobs on run 1, scores the remaining 5 backlog jobs on run 2 without duplicate skips, and never rescores on run 3', async () => {
    const feedCandidates = Array.from({ length: 13 }, (_, i) => makeCandidate(i + 1));
    const store = new Map<string, EligibleBacklogJob>();
    const applications = new Map<number, { jobId: number; status: string }>();
    const scoredJobIdsPerRun: number[][] = [];
    let nextId = 1;

    const runStatefulCycle = async () => {
      const scoredThisRun: number[] = [];
      scoredJobIdsPerRun.push(scoredThisRun);

      return runDiscoveryAndMatchingCycle('scheduled', {
        ensureInitialized: async () => {},
        isGeminiConfigured: () => true,
        acquireAdvisoryLock: async () => ({ acquired: true, release: async () => {} }),
        getScheduleIntervalMinutes: async () => 120,
        getEnabledSources: async () => [
          {
            id: 1,
            name: 'Ethos Life Greenhouse',
            sourceType: 'greenhouse_api',
            endpointUrl: 'https://boards-api.greenhouse.io/v1/boards/ethoslife/jobs?content=true',
            configJson: '{}',
          },
        ],
        fetchFromPermittedSource: async () => ({ candidates: feedCandidates }),
        markSourceChecked: async () => {},
        getUnscoredIndiaBacklogJobs: async (limit) =>
          [...store.values()]
            .filter((j) => j.status === 'New' && j.matchScore === null && j.regionBucket === 'India' && j.isExpired === 0)
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id)
            .slice(0, limit),
        scoreBacklogJob: async (job) => {
          scoredThisRun.push(job.id);
          const stored = [...store.values()].find((s) => s.id === job.id)!;
          stored.matchScore = 92;
          stored.status = 'Awaiting Approval';
          applications.set(stored.id, { jobId: stored.id, status: 'Awaiting Approval' });
          return {
            scored: true,
            matchScore: 92,
            isRelevant: true,
            status: 'Awaiting Approval',
          };
        },
        storeCandidateAndMatch: async (candidate, options) => {
          const canonical = normalizeJobUrl(candidate.jobUrl);
          const existing = store.get(canonical);
          if (existing) {
            return {
              outcome: 'duplicate',
              jobId: existing.id,
              title: existing.title,
              companyName: existing.companyName,
              sourceName: existing.sourceName,
              sourceCategory: 'Company Careers',
              regionBucket: 'India',
            };
          }
          const id = nextId++;
          const runAiMatch = Boolean(options?.runAiMatch);
          const row = makeBacklogRow(id, {
            id,
            title: candidate.title,
            companyName: candidate.companyName,
            jobUrl: canonical,
            status: runAiMatch ? 'Matched' : 'New',
            matchScore: runAiMatch ? 87 : null,
          });
          store.set(canonical, row);
          if (runAiMatch) {
            scoredThisRun.push(id);
            applications.set(id, { jobId: id, status: 'Submitted' });
          }
          return {
            outcome: 'inserted',
            jobId: id,
            title: row.title,
            companyName: row.companyName,
            sourceName: row.sourceName,
            sourceCategory: 'Company Careers',
            regionBucket: 'India',
            matchScore: row.matchScore,
            isRelevant: runAiMatch ? true : null,
            status: row.status,
          };
        },
        insertSchedulerLog: async () => {},
        updateIntegrationRunTimestamps: async () => {},
        recordAuditLog: async () => {},
      });
    };

    const run1 = await runStatefulCycle();
    assert.equal(run1.jobsFound, 13);
    assert.equal(run1.matchesCreated, 8);
    assert.equal(run1.backlogMatchesCreated, 0);
    assert.deepEqual(scoredJobIdsPerRun[0], [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal([...store.values()].filter((j) => j.status === 'New' && j.matchScore === null).length, 5);

    const run2 = await runStatefulCycle();
    assert.equal(run2.duplicatesSkipped, 13);
    assert.equal(run2.jobsFound, 0);
    assert.equal(run2.backlogMatchesCreated, 5);
    assert.equal(run2.matchesCreated, 5);
    assert.deepEqual(scoredJobIdsPerRun[1], [9, 10, 11, 12, 13]);
    assert.equal([...store.values()].filter((j) => j.status === 'New' && j.matchScore === null).length, 0);
    // Earlier application tracking status on job #1 must remain completely untouched
    assert.equal(applications.get(1)?.status, 'Submitted');

    const run3 = await runStatefulCycle();
    assert.equal(run3.duplicatesSkipped, 13);
    assert.equal(run3.backlogMatchesCreated, 0);
    assert.equal(run3.matchesCreated, 0);
    assert.deepEqual(scoredJobIdsPerRun[2], []);
  });

  it('enforces combined 8-job AI budget across older backlog jobs and newly discovered jobs', async () => {
    // Case A: 5 backlog jobs + 6 new jobs -> 5 backlog scored + 3 new scored = 8 attempts total
    const backlogA = Array.from({ length: 5 }, (_, i) => makeBacklogRow(i + 1));
    const newA = Array.from({ length: 6 }, (_, i) => makeCandidate(100 + i));
    const scoredOrderA: string[] = [];

    const resA = await runDiscoveryAndMatchingCycle('scheduled', {
      ensureInitialized: async () => {},
      isGeminiConfigured: () => true,
      acquireAdvisoryLock: async () => ({ acquired: true, release: async () => {} }),
      getScheduleIntervalMinutes: async () => 120,
      getEnabledSources: async () => [
        {
          id: 1,
          name: 'Ethos Life Greenhouse',
          sourceType: 'greenhouse_api',
          endpointUrl: 'https://boards-api.greenhouse.io/v1/boards/ethoslife/jobs?content=true',
          configJson: '{}',
        },
      ],
      fetchFromPermittedSource: async () => ({ candidates: newA }),
      markSourceChecked: async () => {},
      getUnscoredIndiaBacklogJobs: async () => backlogA,
      scoreBacklogJob: async (job) => {
        scoredOrderA.push(`backlog:${job.id}`);
        return { scored: true, matchScore: 84, isRelevant: true, status: 'Matched' };
      },
      storeCandidateAndMatch: async (candidate, options) => {
        if (options?.runAiMatch) {
          scoredOrderA.push(`new:${candidate.externalId}`);
        }
        return {
          outcome: 'inserted',
          jobId: 200,
          title: candidate.title,
          companyName: candidate.companyName,
          sourceName: candidate.sourceName,
          sourceCategory: 'Company Careers',
          regionBucket: 'India',
          matchScore: options?.runAiMatch ? 89 : null,
          status: options?.runAiMatch ? 'Matched' : 'New',
        };
      },
      insertSchedulerLog: async () => {},
      updateIntegrationRunTimestamps: async () => {},
      recordAuditLog: async () => {},
    });

    assert.equal(resA.backlogMatchesCreated, 5);
    assert.equal(resA.matchesCreated, 8);
    assert.equal(resA.jobsFound, 6);
    assert.equal(scoredOrderA.length, 8);
    assert.deepEqual(scoredOrderA, [
      'backlog:1',
      'backlog:2',
      'backlog:3',
      'backlog:4',
      'backlog:5',
      'new:job-100',
      'new:job-101',
      'new:job-102',
    ]);

    // Case B: 10 backlog jobs + 4 new jobs -> 8 oldest backlog scored, 0 new scored
    const backlogB = Array.from({ length: 10 }, (_, i) => makeBacklogRow(i + 1));
    const newB = Array.from({ length: 4 }, (_, i) => makeCandidate(300 + i));
    const scoredOrderB: string[] = [];

    const resB = await runDiscoveryAndMatchingCycle('scheduled', {
      ensureInitialized: async () => {},
      isGeminiConfigured: () => true,
      acquireAdvisoryLock: async () => ({ acquired: true, release: async () => {} }),
      getScheduleIntervalMinutes: async () => 120,
      getEnabledSources: async () => [
        {
          id: 1,
          name: 'Ethos Life Greenhouse',
          sourceType: 'greenhouse_api',
          endpointUrl: 'https://boards-api.greenhouse.io/v1/boards/ethoslife/jobs?content=true',
          configJson: '{}',
        },
      ],
      fetchFromPermittedSource: async () => ({ candidates: newB }),
      markSourceChecked: async () => {},
      getUnscoredIndiaBacklogJobs: async () => backlogB,
      scoreBacklogJob: async (job) => {
        scoredOrderB.push(`backlog:${job.id}`);
        return { scored: true, matchScore: 81, isRelevant: true, status: 'Matched' };
      },
      storeCandidateAndMatch: async (candidate, options) => {
        if (options?.runAiMatch) {
          scoredOrderB.push(`new:${candidate.externalId}`);
        }
        return {
          outcome: 'inserted',
          jobId: 400,
          title: candidate.title,
          companyName: candidate.companyName,
          sourceName: candidate.sourceName,
          sourceCategory: 'Company Careers',
          regionBucket: 'India',
          matchScore: null,
          status: 'New',
        };
      },
      insertSchedulerLog: async () => {},
      updateIntegrationRunTimestamps: async () => {},
      recordAuditLog: async () => {},
    });

    assert.equal(resB.backlogMatchesCreated, 8);
    assert.equal(resB.matchesCreated, 8);
    assert.equal(resB.jobsFound, 4);
    assert.equal(scoredOrderB.length, 8);
    assert.ok(scoredOrderB.every((entry) => entry.startsWith('backlog:')));
  });

  it('halts further AI calls across both backlog and new discovery on Gemini quota exhaustion while saving eligible jobs', async () => {
    const backlog = Array.from({ length: 4 }, (_, i) => makeBacklogRow(i + 1));
    const newCandidates = Array.from({ length: 3 }, (_, i) => makeCandidate(50 + i));
    let geminiCalls = 0;
    const savedNewFlags: boolean[] = [];

    const result = await runDiscoveryAndMatchingCycle('cron', {
      ensureInitialized: async () => {},
      isGeminiConfigured: () => true,
      acquireAdvisoryLock: async () => ({ acquired: true, release: async () => {} }),
      getScheduleIntervalMinutes: async () => 120,
      getEnabledSources: async () => [
        {
          id: 1,
          name: 'Paytm Lever',
          sourceType: 'lever_api',
          endpointUrl: 'https://api.lever.co/v0/postings/paytm?mode=json',
          configJson: '{}',
        },
      ],
      fetchFromPermittedSource: async () => ({ candidates: newCandidates }),
      markSourceChecked: async () => {},
      getUnscoredIndiaBacklogJobs: async () => backlog,
      scoreBacklogJob: async () => {
        geminiCalls += 1;
        return {
          scored: false,
          matchScore: null,
          isRelevant: null,
          status: 'New',
          aiError: '429 RESOURCE_EXHAUSTED: Too Many Requests',
        };
      },
      storeCandidateAndMatch: async (candidate, options) => {
        const runAiMatch = Boolean(options?.runAiMatch);
        if (runAiMatch) geminiCalls += 1;
        savedNewFlags.push(runAiMatch);
        return {
          outcome: 'inserted',
          jobId: 900 + savedNewFlags.length,
          title: candidate.title,
          companyName: candidate.companyName,
          sourceName: candidate.sourceName,
          sourceCategory: 'Company Careers',
          regionBucket: 'India',
          matchScore: null,
          status: 'New',
        };
      },
      insertSchedulerLog: async () => {},
      updateIntegrationRunTimestamps: async () => {},
      recordAuditLog: async () => {},
    });

    assert.equal(geminiCalls, 1);
    assert.equal(result.jobsFound, 3);
    assert.equal(result.matchesCreated, 0);
    assert.deepEqual(savedNewFlags, [false, false, false]);
    assert.match(result.summary, /AI matching paused due to Gemini quota/i);
  });

  it('never sends non-India, already-scored, expired, or incomplete backlog jobs to Gemini', async () => {
    const mixedBacklog: EligibleBacklogJob[] = [
      makeBacklogRow(1, { location: 'New York, NY', workMode: 'Hybrid', descriptionText: 'Works with India team.' }),
      makeBacklogRow(2, { location: 'Remote', workMode: 'Remote', descriptionText: 'Remote global creative team.' }),
      makeBacklogRow(3, { jobUrl: 'javascript:alert(1)' }),
      makeBacklogRow(4, { jobUrl: '' }),
      makeBacklogRow(5, { title: '', companyName: 'Razorpay' }),
      makeBacklogRow(6, { matchScore: 85 }),
      makeBacklogRow(7, { status: 'Approved' }),
      makeBacklogRow(8, { isExpired: 1 }),
      makeBacklogRow(9, { location: 'Pune, Maharashtra, India', workMode: 'On-site', descriptionText: 'Visual Designer in Pune.' }),
      makeBacklogRow(10, {
        location: 'Remote',
        workMode: 'Remote',
        descriptionText: 'Remote role open to candidates residing in India.',
      }),
    ];

    assert.equal(isBacklogJobEligibleForAiScoring(mixedBacklog[0]).eligible, false);
    assert.equal(isBacklogJobEligibleForAiScoring(mixedBacklog[1]).eligible, false);
    assert.equal(isBacklogJobEligibleForAiScoring(mixedBacklog[2]).eligible, false);
    assert.equal(isBacklogJobEligibleForAiScoring(mixedBacklog[3]).eligible, false);
    assert.equal(isBacklogJobEligibleForAiScoring(mixedBacklog[4]).eligible, false);
    assert.equal(isBacklogJobEligibleForAiScoring(mixedBacklog[5]).eligible, false);
    assert.equal(isBacklogJobEligibleForAiScoring(mixedBacklog[6]).eligible, false);
    assert.equal(isBacklogJobEligibleForAiScoring(mixedBacklog[7]).eligible, false);
    assert.equal(isBacklogJobEligibleForAiScoring(mixedBacklog[8]).eligible, true);
    assert.equal(isBacklogJobEligibleForAiScoring(mixedBacklog[9]).eligible, true);

    const scoredIds: number[] = [];
    const result = await runDiscoveryAndMatchingCycle('scheduled', {
      ensureInitialized: async () => {},
      isGeminiConfigured: () => true,
      acquireAdvisoryLock: async () => ({ acquired: true, release: async () => {} }),
      getScheduleIntervalMinutes: async () => 120,
      getEnabledSources: async () => [],
      getUnscoredIndiaBacklogJobs: async () => mixedBacklog,
      scoreBacklogJob: async (job) => {
        scoredIds.push(job.id);
        return { scored: true, matchScore: 90, isRelevant: true, status: 'Awaiting Approval' };
      },
      insertSchedulerLog: async () => {},
      updateIntegrationRunTimestamps: async () => {},
      recordAuditLog: async () => {},
    });

    assert.deepEqual(scoredIds, [9, 10]);
    assert.equal(result.backlogMatchesCreated, 2);
  });
});

describe('Concurrent-Safe Phase 1 Source Seeding', () => {
  it('serializes concurrent seed calls with advisory lock, prevents duplicates, preserves existing configs, and releases lock on error', async () => {
    interface SourceRow {
      id: number;
      name: string;
      sourceType: string;
      sourcePlatform: string;
      endpointUrl: string;
      configJson: string;
      enabled: number;
      lastCheckedAt: string | null;
      lastStatus: string | null;
      lastError: string | null;
      createdAt: string;
    }

    const tableRows: SourceRow[] = [
      {
        id: 1,
        name: 'Priority 1: LinkedIn Job Alert Emails',
        sourceType: 'email_alert_webhook',
        sourcePlatform: 'LinkedIn',
        endpointUrl: '/api/job-assistant/ingest/email-alert-webhook',
        configJson: '{"priority":1}',
        enabled: 1,
        lastCheckedAt: '2026-12-11T08:00:00Z',
        lastStatus: 'ok',
        lastError: '',
        createdAt: '2026-12-01T00:00:00Z',
      },
      {
        id: 7,
        name: 'Custom Disabled Ethos',
        sourceType: 'greenhouse_api',
        sourcePlatform: 'Company Careers',
        endpointUrl: 'HTTPS://BOARDS-API.GREENHOUSE.IO/V1/BOARDS/ETHOSLIFE/JOBS?CONTENT=TRUE/',
        configJson: '{"priority":3,"companyName":"Ethos Life"}',
        enabled: 0,
        lastCheckedAt: '2026-12-11T09:30:00Z',
        lastStatus: 'ok',
        lastError: 'manual pause',
        createdAt: '2026-12-10T00:00:00Z',
      },
    ];
    let nextRowId = 8;

    let lockHeld = false;
    const waiters: Array<() => void> = [];
    const acquireXactLock = async () => {
      while (lockHeld) {
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
      lockHeld = true;
    };
    const releaseXactLock = () => {
      lockHeld = false;
      const next = waiters.shift();
      if (next) next();
    };

    const runSerializedSeedTx = async (ts: string, failInsert = false): Promise<number> => {
      let holding = false;
      const snapshot = tableRows.map((r) => ({ ...r }));
      try {
        const fakeTx = {
          execute: async () => {
            // Verify PHASE_1_SEED_ADVISORY_LOCK_ID is distinct from scheduler ADVISORY_LOCK_ID (95607)
            assert.notEqual(PHASE_1_SEED_ADVISORY_LOCK_ID, 95607);
            await acquireXactLock();
            holding = true;
            return { rows: [] };
          },
          select: () => ({
            from: async () => tableRows.map((r) => ({ endpointUrl: r.endpointUrl })),
          }),
          insert: () => ({
            values: async (rows: Array<Omit<SourceRow, 'id' | 'lastCheckedAt' | 'lastStatus' | 'lastError'>>) => {
              if (failInsert) {
                throw new Error('Simulated transient insert failure');
              }
              await new Promise((r) => setTimeout(r, 15));
              for (const row of rows) {
                tableRows.push({
                  ...row,
                  id: nextRowId++,
                  lastCheckedAt: null,
                  lastStatus: null,
                  lastError: null,
                });
              }
            },
          }),
        } as unknown as Parameters<typeof seedPhase1SourcesInTransaction>[0];

        return await seedPhase1SourcesInTransaction(fakeTx, ts);
      } catch (err) {
        // Simulated transaction rollback restores pre-tx state before releasing pg_advisory_xact_lock
        tableRows.length = 0;
        tableRows.push(...snapshot);
        throw err;
      } finally {
        if (holding) releaseXactLock();
      }
    };

    // Error during lock hold must release the lock so subsequent attempts proceed cleanly
    await assert.rejects(() => runSerializedSeedTx('2026-12-12T01:00:00Z', true), /Simulated transient insert failure/);
    assert.equal(lockHeld, false);

    // Concurrent startup from two instances must serialize and insert only the 6 missing sources once
    const [insertedA, insertedB] = await Promise.all([
      runSerializedSeedTx('2026-12-12T02:00:00Z'),
      runSerializedSeedTx('2026-12-12T02:00:01Z'),
    ]);

    assert.equal(insertedA + insertedB, 6);
    assert.equal(tableRows.length, 8); // 2 existing + 6 missing Phase 1 sources, zero duplicates

    // Existing rows preserve ID, enabled/disabled state, name, and check metadata
    const linkedIn = tableRows.find((r) => r.id === 1)!;
    assert.equal(linkedIn.name, 'Priority 1: LinkedIn Job Alert Emails');
    assert.equal(linkedIn.enabled, 1);
    assert.equal(linkedIn.lastCheckedAt, '2026-12-11T08:00:00Z');

    const customEthos = tableRows.find((r) => r.id === 7)!;
    assert.equal(customEthos.name, 'Custom Disabled Ethos');
    assert.equal(customEthos.enabled, 0);
    assert.equal(customEthos.lastStatus, 'ok');
    assert.equal(customEthos.lastError, 'manual pause');
  });
});

describe('Phase A LinkedIn & Naukri Email Integration', () => {
  it('parses LinkedIn saved-job reminder emails including ?trk=...footer... parameters and /comm/jobs/view links', () => {
    const savedReminderHtml = `
      <div>
        <p>Your saved job</p>
        <p>Complete your application before it closes</p>
        <p>Apply before 20 Dec 2026</p>
        <a href="https://www.linkedin.com/comm/jobs/view/3987654321?trk=eml-job-saved-reminder-footer-cta&midToken=AQE123&eid=xyz">
          Senior Graphic Designer
        </a>
        <p>Razorpay · Bengaluru, Karnataka, India (Hybrid) · Easy Apply · Actively recruiting</p>
        <p>5-8 years</p>
        <a href="https://www.linkedin.com/comm/jobs/view/3987654321?trk=eml-apply-btn">Apply now</a>
        <a href="https://www.linkedin.com/psettings/email-preferences">Unsubscribe</a>
      </div>
    `;

    const parsed = parseEmailAlertContent(savedReminderHtml, 'auto', {
      from: 'LinkedIn <jobs-noreply@linkedin.com>',
      subject: 'Your saved job: Senior Graphic Designer at Razorpay',
    });

    assert.equal(parsed.detectedPlatform, 'LinkedIn Job Alert');
    assert.equal(parsed.candidates.length, 1);
    const job = parsed.candidates[0];
    assert.equal(job.jobUrl, 'https://www.linkedin.com/jobs/view/3987654321');
    assert.equal(job.title, 'Senior Graphic Designer');
    assert.equal(job.companyName, 'Razorpay');
    assert.equal(job.location, 'Bengaluru, Karnataka, India');
    assert.equal(job.workMode, 'Hybrid');
    assert.equal(job.sourceName, 'LinkedIn Job Alert');
    assert.equal(job.sourceCategory, 'LinkedIn');
    assert.equal(job.sourcePriority, 1);

    // Subject-based saved-job reminder fallback when body only contains CTA & URL
    const minimalSavedReminder = `
      Your saved job
      Complete your application
      Pune, Maharashtra, India
      https://in.linkedin.com/comm/jobs/view/senior-visual-designer-at-paytm-4123456789?trk=eml-footer-cta
    `;
    const minimalParsed = parseEmailAlertContent(minimalSavedReminder, 'auto', {
      from: 'LinkedIn <jobs-noreply@linkedin.com>',
      subject: 'Complete your application for Senior Visual Designer at Paytm',
    });
    assert.equal(minimalParsed.candidates.length, 1);
    assert.equal(minimalParsed.candidates[0].jobUrl, 'https://www.linkedin.com/jobs/view/4123456789');
    assert.equal(minimalParsed.candidates[0].title, 'Senior Visual Designer');
    assert.equal(minimalParsed.candidates[0].companyName, 'Paytm');
    assert.equal(minimalParsed.candidates[0].location, 'Pune, Maharashtra, India');
  });

  it('parses LinkedIn digest alerts, collections URLs, and Naukri alerts while stripping UI noise and preserving India-only rules', () => {
    const mixedAlertHtml = `
      <p>Your job alert for Graphic Designer in India</p>
      <div class="card">
        <a href="https://www.linkedin.com/jobs/collections/recommended/?currentJobId=4012345678&trk=eml-footer">
          Creative Designer
        </a>
        <p>Ethos Life · Promoted · Easy Apply</p>
        <p>Bengaluru, India (Remote)</p>
      </div>
      <div class="card">
        <a href="https://www.naukri.com/job-listings-presentation-designer-zeta-global-pune-3-to-6-years-55667788?src=jobAlert&utm_source=email">
          Presentation Designer
        </a>
        <p>Zeta Global 4.2 ★ (180 Reviews)</p>
        <p>Pune, Maharashtra · 3-6 Yrs · 12-16 LPA</p>
        <p>Keyskills: PowerPoint, Keynote, Brand Guidelines, Graphic Design</p>
      </div>
      <div class="card">
        <a href="https://www.naukri.com/jd/brand-identity-designer-studio-uk-998877?utm_medium=email">
          Brand Identity Designer
        </a>
        <p>Studio North · London, United Kingdom · Full-time</p>
      </div>
    `;

    const parsed = parseEmailAlertContent(mixedAlertHtml, 'auto', {
      from: 'Job Alerts <alerts@naukri.com>',
      subject: 'New jobs for you',
    });

    assert.equal(parsed.candidates.length, 3);

    const [c1, c2, c3] = parsed.candidates;
    assert.equal(c1.jobUrl, 'https://www.linkedin.com/jobs/view/4012345678');
    assert.equal(c1.title, 'Creative Designer');
    assert.equal(c1.companyName, 'Ethos Life');
    assert.equal(c1.location, 'Bengaluru, India');
    assert.equal(c1.workMode, 'Remote');

    assert.equal(
      c2.jobUrl,
      'https://www.naukri.com/job-listings-presentation-designer-zeta-global-pune-3-to-6-years-55667788?src=jobAlert',
    );
    assert.equal(c2.title, 'Presentation Designer');
    assert.equal(c2.companyName, 'Zeta Global');
    assert.equal(c2.location, 'Pune, Maharashtra');
    assert.equal(c2.experienceRequired, '3-6 Yrs');
    assert.equal(c2.salaryInfo, '12-16 LPA');
    assert.equal(c2.sourceName, 'Naukri.com Job Alert');
    assert.equal(c2.sourceCategory, 'Naukri');

    // Overseas job must NOT inherit "India" from the top email header ("Your job alert for Graphic Designer in India")
    assert.equal(c3.jobUrl, 'https://www.naukri.com/jd/brand-identity-designer-studio-uk-998877');
    assert.equal(c3.location, 'London, United Kingdom');
    const c3IndiaEval = evaluateIndiaJobLocation({
      location: c3.location,
      workMode: c3.workMode,
      descriptionText: c3.descriptionText,
      title: c3.title,
    });
    assert.equal(c3IndiaEval.eligible, false);
    assert.equal(c3IndiaEval.regionBucket, 'Outside India / Restricted');
  });

  it('normalizes equivalent LinkedIn job URLs into identical canonical URLs and dedupe keys', () => {
    const variants = [
      'https://www.linkedin.com/jobs/view/3999111222/?utm_source=email&trk=abc',
      'https://www.linkedin.com/comm/jobs/view/3999111222?midToken=xyz&trkEmail=eml-footer',
      'https://in.linkedin.com/jobs/view/senior-graphic-designer-at-razorpay-3999111222?originalsubdomain=in',
      'https://www.linkedin.com/jobs/collections/recommended/?currentJobId=3999111222&trk=eml',
    ];

    const normalized = variants.map((u) => normalizeJobUrl(u));
    for (const u of normalized) {
      assert.equal(u, 'https://www.linkedin.com/jobs/view/3999111222');
      assert.equal(
        buildDedupeKey('Razorpay', 'Senior Graphic Designer', u),
        buildDedupeKey('Razorpay', 'Senior Graphic Designer', normalized[0]),
      );
    }
  });

  it('caps email batch Gemini scoring at 8 attempts, ignores duplicates/non-India in budget, and activates quota circuit breaker', async () => {
    assert.equal(MAX_AI_SCORED_JOBS_PER_EMAIL_BATCH, 8);

    // 2 non-India + 2 duplicates + 11 eligible new India jobs = 15 parsed -> only 8 AI attempts used, 3 saved as New
    const batchCandidates: DiscoveredCandidate[] = [
      ...Array.from({ length: 2 }, (_, i) => ({
        ...makeCandidate(10 + i, 'Overseas Co'),
        jobUrl: `https://www.linkedin.com/jobs/view/${1000 + i}`,
        location: 'London, United Kingdom',
        sourceName: 'LinkedIn Job Alert',
        sourceCategory: 'LinkedIn' as const,
        sourcePriority: 1,
      })),
      ...Array.from({ length: 2 }, (_, i) => ({
        ...makeCandidate(20 + i, 'Dup Co'),
        jobUrl: `https://www.linkedin.com/jobs/view/${2000 + i}`,
        location: 'Mumbai, India',
        sourceName: 'LinkedIn Job Alert',
        sourceCategory: 'LinkedIn' as const,
        sourcePriority: 1,
      })),
      ...Array.from({ length: 11 }, (_, i) => ({
        ...makeCandidate(30 + i, 'India Co'),
        jobUrl: `https://www.linkedin.com/jobs/view/${3000 + i}`,
        location: 'Pune, India',
        sourceName: 'LinkedIn Job Alert',
        sourceCategory: 'LinkedIn' as const,
        sourcePriority: 1,
      })),
    ];

    const aiFlagsForEligible: boolean[] = [];
    const batchRes = await ingestEmailCandidatesWithBudget(batchCandidates, {
      actor: 'webhook',
      runAiMatch: true,
      validateUrl: async () => {},
      isGeminiReady: () => true,
      storeCandidate: async (candidate, opts) => {
        if (candidate.location === 'London, United Kingdom') {
          return {
            outcome: 'location_excluded',
            title: candidate.title,
            companyName: candidate.companyName,
            sourceName: candidate.sourceName,
            sourceCategory: 'LinkedIn',
            regionBucket: 'Outside India / Restricted',
          };
        }
        if (candidate.companyName === 'Dup Co') {
          return {
            outcome: 'duplicate',
            jobId: 90,
            title: candidate.title,
            companyName: candidate.companyName,
            sourceName: candidate.sourceName,
            sourceCategory: 'LinkedIn',
            regionBucket: 'India',
          };
        }
        aiFlagsForEligible.push(Boolean(opts?.runAiMatch));
        return {
          outcome: 'inserted',
          jobId: 300 + aiFlagsForEligible.length,
          title: candidate.title,
          companyName: candidate.companyName,
          sourceName: candidate.sourceName,
          sourceCategory: 'LinkedIn',
          regionBucket: 'India',
          matchScore: opts?.runAiMatch ? 90 : null,
          isRelevant: opts?.runAiMatch ? true : null,
          status: opts?.runAiMatch ? 'Matched' : 'New',
        };
      },
    });

    assert.equal(batchRes.locationExcluded, 2);
    assert.equal(batchRes.duplicates, 2);
    assert.equal(batchRes.inserted, 11);
    assert.equal(batchRes.aiAttemptsUsed, 8);
    assert.equal(batchRes.aiQuotaExhausted, false);
    assert.deepEqual(aiFlagsForEligible, [true, true, true, true, true, true, true, true, false, false, false]);

    // Quota circuit breaker: 1st eligible job hits 429 quota -> remaining 4 saved as New with 0 extra Gemini calls
    const quotaCandidates = Array.from({ length: 5 }, (_, i) => ({
      ...makeCandidate(50 + i, 'Paytm'),
      jobUrl: `https://www.naukri.com/jd/designer-${5000 + i}`,
      location: 'Bengaluru, India',
      sourceName: 'Naukri.com Job Alert',
      sourceCategory: 'Naukri' as const,
      sourcePriority: 2,
    }));

    const quotaAiFlags: boolean[] = [];
    const quotaRes = await ingestEmailCandidatesWithBudget(quotaCandidates, {
      actor: 'owner',
      runAiMatch: true,
      validateUrl: async () => {},
      isGeminiReady: () => true,
      storeCandidate: async (candidate, opts) => {
        quotaAiFlags.push(Boolean(opts?.runAiMatch));
        return {
          outcome: 'inserted',
          jobId: 500 + quotaAiFlags.length,
          title: candidate.title,
          companyName: candidate.companyName,
          sourceName: candidate.sourceName,
          sourceCategory: 'Naukri',
          regionBucket: 'India',
          matchScore: null,
          isRelevant: null,
          status: 'New',
          aiError: opts?.runAiMatch ? '429 RESOURCE_EXHAUSTED: Quota exceeded' : undefined,
        };
      },
    });

    assert.equal(quotaRes.inserted, 5);
    assert.equal(quotaRes.aiAttemptsUsed, 1);
    assert.equal(quotaRes.aiQuotaExhausted, true);
    assert.deepEqual(quotaAiFlags, [true, false, false, false, false]);
  });
});

describe('Phase A.1 Batch Webhook, Combined 8-Call Gemini Budget & Cooldown Security', () => {
  it('shares a single 8-call Gemini budget across multiple emails and leaves overflow eligible jobs as New for scheduler backlog', async () => {
    const email1 = {
      messageId: 'msg-1',
      threadId: 'thread-1',
      from: 'LinkedIn <jobs-noreply@linkedin.com>',
      subject: 'Your job alert for Graphic Designer in India',
      html: Array.from(
        { length: 5 },
        (_, i) => `
        <div>
          <a href="https://www.linkedin.com/jobs/view/710000${i}">Senior Graphic Designer ${i}</a>
          <p>Razorpay · Bengaluru, India (Hybrid)</p>
        </div>`,
      ).join('\n'),
    };
    const email2 = {
      messageId: 'msg-2',
      threadId: 'thread-2',
      from: 'LinkedIn <jobs-noreply@linkedin.com>',
      subject: 'Your saved jobs reminder',
      html: Array.from(
        { length: 4 },
        (_, i) => `
        <div>
          <a href="https://www.linkedin.com/comm/jobs/view/720000${i}?trk=eml-footer">Visual Designer ${i}</a>
          <p>Paytm · Pune, India (On-site)</p>
        </div>`,
      ).join('\n'),
    };
    const email3 = {
      messageId: 'msg-3',
      threadId: 'thread-3',
      from: 'Naukri Alerts <alerts@naukri.com>',
      subject: 'Recommended jobs for you',
      html: Array.from(
        { length: 4 },
        (_, i) => `
        <div>
          <a href="https://www.naukri.com/jd/brand-designer-meesho-${730000 + i}">Brand Designer ${i}</a>
          <p>Meesho · Bengaluru, Maharashtra</p>
        </div>`,
      ).join('\n'),
    };

    const storedRows = new Map<string, EligibleBacklogJob>();
    let nextId = 1;
    let totalGeminiCalls = 0;

    const batchRes = await ingestEmailBatchWithBudget([email1, email2, email3], {
      actor: 'webhook',
      runAiMatch: true,
      isGeminiReady: () => true,
      validateUrl: async () => {},
      checkCooldown: async () => ({ active: false, cooldownUntilIso: '', remainingSeconds: 0, reason: '' }),
      persistCooldown: async (errMsg) => ({
        active: true,
        cooldownUntilIso: '2026-12-12T12:00:00Z',
        remainingSeconds: 1800,
        reason: errMsg,
      }),
      storeCandidate: async (candidate, opts) => {
        const canonical = normalizeJobUrl(candidate.jobUrl);
        const existing = storedRows.get(canonical);
        if (existing) {
          return {
            outcome: 'duplicate',
            jobId: existing.id,
            title: candidate.title,
            companyName: candidate.companyName,
            sourceName: candidate.sourceName,
            sourceCategory: candidate.sourceCategory || 'LinkedIn',
            regionBucket: 'India',
            geminiCallsUsed: 0,
          };
        }

        const id = nextId++;
        const budget = opts?.aiBudget;
        let geminiCallsForJob = 0;
        let scoredStatus = 'New';
        let matchScore: number | null = null;

        if (opts?.runAiMatch && budget && budget.usedCalls < budget.maxCalls) {
          // 1st Gemini call: analyzeJobWithGemini
          budget.usedCalls += 1;
          geminiCallsForJob += 1;
          totalGeminiCalls += 1;
          // Every 2nd scored job is a high match requiring prepareApplicationWithGemini when budget allows
          const isHighMatch = id % 2 === 0;
          if (isHighMatch && budget.usedCalls < budget.maxCalls) {
            budget.usedCalls += 1;
            geminiCallsForJob += 1;
            totalGeminiCalls += 1;
            scoredStatus = 'Awaiting Approval';
            matchScore = 91;
          } else {
            scoredStatus = isHighMatch ? 'Awaiting Approval' : 'Matched';
            matchScore = isHighMatch ? 91 : 76;
          }
        }

        const row = makeBacklogRow(id, {
          id,
          title: candidate.title,
          companyName: candidate.companyName,
          jobUrl: canonical,
          location: candidate.location,
          workMode: candidate.workMode,
          status: scoredStatus,
          matchScore,
          regionBucket: 'India',
        });
        storedRows.set(canonical, row);

        return {
          outcome: 'inserted',
          jobId: id,
          title: row.title,
          companyName: row.companyName,
          sourceName: row.sourceName,
          sourceCategory: candidate.sourceCategory || 'LinkedIn',
          regionBucket: 'India',
          matchScore,
          isRelevant: matchScore !== null ? true : null,
          status: scoredStatus,
          geminiCallsUsed: geminiCallsForJob,
        };
      },
    });

    assert.equal(MAX_GEMINI_CALLS_PER_EMAIL_BATCH, 8);
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.emailsProcessed, 3);
    assert.equal(batchRes.emailsSucceeded, 3);
    assert.equal(batchRes.emailsFailed, 0);
    assert.equal(batchRes.parsed, 13);
    assert.equal(batchRes.inserted, 13);
    assert.equal(batchRes.geminiCallsUsed, 8);
    assert.equal(totalGeminiCalls, 8);

    // Every overflow unscored job remains status='New', matchScore=null and passes scheduler backlog eligibility
    const unscoredBacklog = [...storedRows.values()].filter((r) => r.status === 'New' && r.matchScore === null);
    assert.ok(unscoredBacklog.length >= 5);
    for (const row of unscoredBacklog) {
      assert.equal(isBacklogJobEligibleForAiScoring(row).eligible, true);
    }

    // Scheduler subsequently picks up unscored email-overflow jobs
    const backlogScoredIds: number[] = [];
    const schedResult = await runDiscoveryAndMatchingCycle('scheduled', {
      ensureInitialized: async () => {},
      isGeminiConfigured: () => true,
      acquireAdvisoryLock: async () => ({ acquired: true, release: async () => {} }),
      getScheduleIntervalMinutes: async () => 120,
      getEnabledSources: async () => [],
      getUnscoredIndiaBacklogJobs: async (limit) => unscoredBacklog.slice(0, limit),
      scoreBacklogJob: async (job) => {
        backlogScoredIds.push(job.id);
        return { scored: true, matchScore: 86, isRelevant: true, status: 'Matched' };
      },
      insertSchedulerLog: async () => {},
      updateIntegrationRunTimestamps: async () => {},
      recordAuditLog: async () => {},
    });
    assert.equal(schedResult.backlogMatchesCreated, unscoredBacklog.length);
    assert.equal(backlogScoredIds.length, unscoredBacklog.length);
  });

  it('counts BOTH analyzeJobWithGemini and prepareApplicationWithGemini in the real 8-call ceiling', async () => {
    // Wire lightweight in-memory db mocks to run real scoreSavedJobWithGemini + autoPrepareApplicationDraftForJob
    const jobStore = new Map<
      number,
      {
        id: number;
        title: string;
        companyName: string;
        jobUrl: string;
        location: string;
        workMode: string;
        salaryInfo: string;
        experienceRequired: string;
        sourceName: string;
        descriptionText: string;
        recommendedResume: string;
        aiRationale: string;
        matchScore: number | null;
        isRelevant: number | null;
        status: string;
      }
    >();
    const appStore = new Map<number, { id: number; jobId: number; coverLetter: string; notes: string }>();

    for (let id = 1; id <= 6; id++) {
      jobStore.set(id, {
        id,
        title: `Senior Graphic Designer ${id}`,
        companyName: 'Razorpay',
        jobUrl: `https://www.linkedin.com/jobs/view/88000${id}`,
        location: 'Bengaluru, India',
        workMode: 'Hybrid',
        salaryInfo: '',
        experienceRequired: '5+ yrs',
        sourceName: 'LinkedIn Job Alert',
        descriptionText: 'Senior Graphic Designer in Bengaluru, India.',
        recommendedResume: 'Brand & Visual Design Resume',
        aiRationale: '',
        matchScore: null,
        isRelevant: null,
        status: 'New',
      });
    }

    // Intercept db.select / db.update / db.insert / db.transaction minimally on db object
    let selectPhase = 0;
    let activeJobId = 1;
    mock.method(db, 'select', () => ({
      from: () => ({
        where: () => ({
          limit: async () => {
            selectPhase += 1;
            // Odd selects inside scoreSavedJobWithGemini read integrationSettings; autoPrepare reads job then integrationSettings
            if (selectPhase % 3 === 1) {
              return [{ minMatchScoreNotify: 80, whatsappTemplateApproval: 'tpl_approval' }];
            }
            if (selectPhase % 3 === 2) {
              const j = jobStore.get(activeJobId);
              return j ? [j] : [];
            }
            return [{ minMatchScoreNotify: 80, whatsappTemplateApproval: 'tpl_approval' }];
          },
        }),
      }),
    }) as unknown as ReturnType<typeof db.select>);

    mock.method(db, 'update', () => ({
      set: (values: Record<string, unknown>) => ({
        where: () => ({
          returning: async () => {
            const j = jobStore.get(activeJobId);
            if (!j) return [];
            j.matchScore = (values['matchScore'] as number) ?? j.matchScore;
            j.isRelevant = (values['isRelevant'] as number) ?? j.isRelevant;
            j.status = (values['status'] as string) ?? j.status;
            return [{ id: j.id }];
          },
        }),
      }),
    }) as unknown as ReturnType<typeof db.update>);

    mock.method(db, 'transaction', async (fn: (tx: unknown) => Promise<void>) => {
      const tx = {
        select: () => ({
          from: () => ({
            where: () => ({
              limit: async () => {
                const a = appStore.get(activeJobId);
                return a ? [a] : [];
              },
            }),
          }),
        }),
        insert: () => ({
          values: (vals: Record<string, unknown>) => ({
            returning: async () => {
              const appId = 500 + activeJobId;
              appStore.set(activeJobId, {
                id: appId,
                jobId: activeJobId,
                coverLetter: String(vals['coverLetter'] || ''),
                notes: String(vals['notes'] || ''),
              });
              return [{ id: appId }];
            },
          }),
        }),
        update: () => ({
          set: () => ({
            where: async () => {},
          }),
        }),
      };
      await fn(tx);
    });

    // Also satisfy ensureInitialized / getProfile / recordAuditLog via db table queries (profile/settings/auditLogs)
    // Bypass ensureInitialized & auditLogs cleanly by letting select/insert handle profile + auditLogs too:
    let analyzeCalls = 0;
    let prepareCalls = 0;
    const budget = createGeminiCallBudget(8);

    const fakeProfile = {
      full_name: 'Pratik Hajgude',
      headline: 'Senior Graphic & Presentation Designer',
      email: 'pratik@example.com',
      phone: '+919999999999',
      location: 'Pune, India',
      linkedin_url: 'https://linkedin.com/in/test',
      behance_url: 'https://behance.net/test',
      portfolio_url: 'https://prarts.in',
      years_experience: 8,
      target_roles: ['Senior Graphic Designer'],
      skills: ['Graphic Design', 'Branding'],
      tools: ['Illustrator', 'Photoshop'],
      preferred_locations: ['Pune', 'Bengaluru'],
      work_modes: ['Hybrid', 'Remote'],
      salary_expectation: '20 LPA',
      experience_summary: '8+ years graphic & presentation design.',
      education_summary: 'B.Des',
      resume_versions: [{ id: 'brand', name: 'Brand & Visual Design Resume', focus: 'Branding', fileRef: 'resume-brand.pdf' }],
      updated_at: '2026-12-12T00:00:00Z',
    };

    // 4 high-match jobs (4 analyze + 4 prepare = 8 calls) -> 5th job must use 0 calls!
    const results = [];
    for (let id = 1; id <= 5; id++) {
      activeJobId = id;
      selectPhase = 0;
      const job = jobStore.get(id)!;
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
          actor: 'webhook',
          notifyWhatsApp: false,
          aiBudget: budget,
          isGeminiReady: () => true,
          ensureInitFn: async () => {},
          getProfileFn: async () => fakeProfile,
          recordAuditFn: async () => {},
          analyzeJobFn: async () => {
            analyzeCalls += 1;
            return {
              matchScore: 92,
              isRelevant: true,
              regionBucket: 'India',
              location: 'Bengaluru, India',
              workMode: 'Hybrid',
              salaryInfo: '',
              experienceRequired: '5+ yrs',
              matchingSkills: ['Graphic Design'],
              missingOrPreferredSkills: [],
              experienceSuitability: 'Strong match',
              responsibilities: ['Visual design'],
              recommendedResume: 'Brand & Visual Design Resume',
              rationale: 'Strong portfolio match.',
            };
          },
          prepareAppFn: async () => {
            prepareCalls += 1;
            return {
              recommendedResume: 'Brand & Visual Design Resume',
              resumeRationale: 'Best fit',
              coverLetter: 'Prepared cover letter',
              screeningAnswers: [],
              preparedFields: [],
              missingInfo: [],
            };
          },
        },
      );
      results.push(res);
    }

    assert.equal(results.length, 5);
    assert.equal(analyzeCalls, 4);
    assert.equal(prepareCalls, 4);
    assert.equal(analyzeCalls + prepareCalls, 8);
    assert.equal(budget.usedCalls, 8);
    assert.equal(results[4].scored, false);
    assert.equal(results[4].status, 'New');
    assert.equal(results[4].geminiCallsUsed, 0);

    // Edge case: 7 regular calls used (usedCalls=7), 1 slot left ->
    // 1 analyze call allowed (usedCalls becomes 8), then prepareApplicationWithGemini sees !canUseGeminiCall -> blocked cleanly!
    const edgeBudget = createGeminiCallBudget(8);
    edgeBudget.usedCalls = 7;
    activeJobId = 6;
    selectPhase = 0;
    let edgeAnalyze = 0;
    let edgePrepare = 0;
    const edgeRes = await scoreSavedJobWithGemini(
      {
        id: 6,
        title: jobStore.get(6)!.title,
        companyName: 'Razorpay',
        location: 'Bengaluru, India',
        workMode: 'Hybrid',
        salaryInfo: '',
        experienceRequired: '5+ yrs',
        sourceName: 'LinkedIn Job Alert',
        descriptionText: 'Senior Graphic Designer in Bengaluru, India.',
        initialRegionBucket: 'India',
      },
      {
        actor: 'webhook',
        notifyWhatsApp: false,
        aiBudget: edgeBudget,
        isGeminiReady: () => true,
        ensureInitFn: async () => {},
        getProfileFn: async () => fakeProfile,
        recordAuditFn: async () => {},
        analyzeJobFn: async () => {
          edgeAnalyze += 1;
          return {
            matchScore: 95,
            isRelevant: true,
            regionBucket: 'India',
            location: 'Bengaluru, India',
            workMode: 'Hybrid',
            salaryInfo: '',
            experienceRequired: '5+ yrs',
            matchingSkills: ['Graphic Design'],
            missingOrPreferredSkills: [],
            experienceSuitability: 'Strong match',
            responsibilities: ['Visual design'],
            recommendedResume: 'Brand & Visual Design Resume',
            rationale: 'Strong portfolio match.',
          };
        },
        prepareAppFn: async () => {
          edgePrepare += 1;
          return {
            recommendedResume: 'Brand & Visual Design Resume',
            resumeRationale: 'Best fit',
            coverLetter: 'Should not execute when 8th slot already used by analyze',
            screeningAnswers: [],
            preparedFields: [],
            missingInfo: [],
          };
        },
      },
    );
    assert.equal(edgeAnalyze, 1);
    assert.equal(edgePrepare, 0);
    assert.equal(edgeBudget.usedCalls, 8);
    assert.equal(edgeRes.geminiCallsUsed, 1);
    assert.equal(edgeRes.autoPrepared, true);
    assert.match(edgeRes.aiError || '', /budget.*reached/i);
  });

  it('activates persistent cooldown on quota error across separate batches and stops further Gemini calls until reset', async () => {
    let persistedCooldown: GeminiCooldownState = {
      active: false,
      cooldownUntilIso: '',
      remainingSeconds: 0,
      reason: '',
    };
    let persistCount = 0;
    let geminiCallsBatch1 = 0;
    let geminiCallsBatch2 = 0;

    const batch1Email1 = {
      messageId: 'q-1',
      threadId: 'qt-1',
      from: 'LinkedIn <jobs-noreply@linkedin.com>',
      subject: 'Your job alert',
      html: `<a href="https://www.linkedin.com/jobs/view/910001">Senior Designer</a><p>Razorpay · Bengaluru, India</p>`,
    };
    const batch1Email2 = {
      messageId: 'q-2',
      threadId: 'qt-2',
      from: 'Naukri Alerts <alerts@naukri.com>',
      subject: 'New jobs',
      html: `<a href="https://www.naukri.com/jd/visual-designer-paytm-910002">Visual Designer</a><p>Paytm · Pune, India</p>`,
    };

    const res1 = await ingestEmailBatchWithBudget([batch1Email1, batch1Email2], {
      actor: 'webhook',
      runAiMatch: true,
      isGeminiReady: () => true,
      validateUrl: async () => {},
      checkCooldown: async () => persistedCooldown,
      persistCooldown: async (errMsg) => {
        persistCount += 1;
        persistedCooldown = {
          active: true,
          cooldownUntilIso: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
          remainingSeconds: 1800,
          reason: sanitizeAiErrorMessage(errMsg),
        };
        return persistedCooldown;
      },
      storeCandidate: async (candidate, opts) => {
        if (opts?.runAiMatch) {
          geminiCallsBatch1 += 1;
          return {
            outcome: 'inserted',
            jobId: 1,
            title: candidate.title,
            companyName: candidate.companyName,
            sourceName: candidate.sourceName,
            sourceCategory: 'LinkedIn',
            regionBucket: 'India',
            matchScore: null,
            status: 'New',
            aiError: '429 RESOURCE_EXHAUSTED with key AIzaSySecretKey1234567890',
            geminiCallsUsed: 1,
          };
        }
        return {
          outcome: 'inserted',
          jobId: 2,
          title: candidate.title,
          companyName: candidate.companyName,
          sourceName: candidate.sourceName,
          sourceCategory: 'Naukri',
          regionBucket: 'India',
          matchScore: null,
          status: 'New',
          geminiCallsUsed: 0,
        };
      },
    });

    assert.equal(geminiCallsBatch1, 1);
    assert.equal(persistCount, 1);
    assert.equal(res1.aiQuotaExhausted, true);
    assert.equal(res1.cooldownActive, true);
    assert.ok(!res1.aiNotice.includes('AIzaSySecretKey'));
    assert.ok(persistedCooldown.reason.includes('[REDACTED_KEY]'));

    // Separate second webhook batch while cooldown is active: MUST make 0 Gemini calls and still save jobs as New
    const batch2Email = {
      messageId: 'q-3',
      threadId: 'qt-3',
      from: 'LinkedIn <jobs-noreply@linkedin.com>',
      subject: 'Your job alert',
      html: `<a href="https://www.linkedin.com/jobs/view/910003">Presentation Designer</a><p>Meesho · Bengaluru, India</p>`,
    };

    const res2 = await ingestEmailBatchWithBudget([batch2Email], {
      actor: 'webhook',
      runAiMatch: true,
      isGeminiReady: () => true,
      validateUrl: async () => {},
      checkCooldown: async () => persistedCooldown,
      persistCooldown: async () => persistedCooldown,
      storeCandidate: async (candidate, opts) => {
        if (opts?.runAiMatch) geminiCallsBatch2 += 1;
        return {
          outcome: 'inserted',
          jobId: 3,
          title: candidate.title,
          companyName: candidate.companyName,
          sourceName: candidate.sourceName,
          sourceCategory: 'LinkedIn',
          regionBucket: 'India',
          matchScore: null,
          status: 'New',
          geminiCallsUsed: 0,
        };
      },
    });

    assert.equal(geminiCallsBatch2, 0);
    assert.equal(res2.inserted, 1);
    assert.equal(res2.cooldownActive, true);
    assert.equal(res2.aiQuotaExhausted, true);
    assert.match(res2.aiNotice, /cooldown active/i);

    // Once cooldown expires or is cleared, scoring resumes cleanly
    persistedCooldown = { active: false, cooldownUntilIso: '', remainingSeconds: 0, reason: '' };
    const res3 = await ingestEmailBatchWithBudget(
      [
        {
          messageId: 'q-4',
          threadId: 'qt-4',
          from: 'LinkedIn <jobs-noreply@linkedin.com>',
          subject: 'Your job alert',
          html: `<a href="https://www.linkedin.com/jobs/view/910004">Graphic Designer</a><p>Razorpay · Pune, India</p>`,
        },
      ],
      {
        actor: 'webhook',
        runAiMatch: true,
        isGeminiReady: () => true,
        validateUrl: async () => {},
        checkCooldown: async () => persistedCooldown,
        persistCooldown: async () => persistedCooldown,
        storeCandidate: async (candidate, opts) => {
          assert.equal(Boolean(opts?.runAiMatch), true);
          return {
            outcome: 'inserted',
            jobId: 4,
            title: candidate.title,
            companyName: candidate.companyName,
            sourceName: candidate.sourceName,
            sourceCategory: 'LinkedIn',
            regionBucket: 'India',
            matchScore: 88,
            status: 'Awaiting Approval',
            geminiCallsUsed: 1,
          };
        },
      },
    );

    assert.equal(res3.geminiCallsUsed, 1);
    assert.equal(res3.cooldownActive, false);
    assert.equal(res3.aiQuotaExhausted, false);
  });

  it('ignores duplicate emails and LinkedIn URL variants so duplicates consume zero budget calls', async () => {
    const email1 = {
      messageId: 'd-1',
      threadId: 'dt-1',
      from: 'LinkedIn <jobs-noreply@linkedin.com>',
      subject: 'Your job alert',
      html: `<a href="https://www.linkedin.com/jobs/view/950001?trk=eml1">Senior Designer</a><p>Razorpay · Bengaluru, India</p>`,
    };
    const email2DuplicateVariant = {
      messageId: 'd-2',
      threadId: 'dt-2',
      from: 'LinkedIn <jobs-noreply@linkedin.com>',
      subject: 'Your saved job',
      html: `<a href="https://in.linkedin.com/comm/jobs/view/senior-designer-at-razorpay-950001?midToken=xyz">Senior Designer</a><p>Razorpay · Bengaluru, India</p>`,
    };

    const seenKeys = new Set<string>();
    const res = await ingestEmailBatchWithBudget([email1, email2DuplicateVariant], {
      actor: 'webhook',
      runAiMatch: true,
      isGeminiReady: () => true,
      validateUrl: async () => {},
      checkCooldown: async () => ({ active: false, cooldownUntilIso: '', remainingSeconds: 0, reason: '' }),
      persistCooldown: async (m) => ({ active: false, cooldownUntilIso: '', remainingSeconds: 0, reason: m }),
      storeCandidate: async (candidate, opts) => {
        const canonical = normalizeJobUrl(candidate.jobUrl);
        const key = buildDedupeKey(candidate.companyName, candidate.title, canonical);
        if (seenKeys.has(key)) {
          return {
            outcome: 'duplicate',
            jobId: 1,
            title: candidate.title,
            companyName: candidate.companyName,
            sourceName: candidate.sourceName,
            sourceCategory: 'LinkedIn',
            regionBucket: 'India',
            geminiCallsUsed: 0,
          };
        }
        seenKeys.add(key);
        if (opts?.aiBudget) opts.aiBudget.usedCalls += 1;
        return {
          outcome: 'inserted',
          jobId: 1,
          title: candidate.title,
          companyName: candidate.companyName,
          sourceName: candidate.sourceName,
          sourceCategory: 'LinkedIn',
          regionBucket: 'India',
          matchScore: 84,
          status: 'Matched',
          geminiCallsUsed: 1,
        };
      },
    });

    assert.equal(res.inserted, 1);
    assert.equal(res.duplicates, 1);
    assert.equal(res.geminiCallsUsed, 1);
  });

  it('isolates per-email failures inside a batch so only successful emails are marked ok', async () => {
    const res = await ingestEmailBatchWithBudget(
      [
        {
          messageId: 'ok-1',
          threadId: 't-ok-1',
          from: 'LinkedIn <jobs-noreply@linkedin.com>',
          subject: 'Your job alert',
          html: `<a href="https://www.linkedin.com/jobs/view/960001">Graphic Designer</a><p>Razorpay · Bengaluru, India</p>`,
        },
        {
          messageId: 'fail-2',
          threadId: 't-fail-2',
          from: 'LinkedIn <jobs-noreply@linkedin.com>',
          subject: 'Broken email payload',
          html: `<a href="https://www.linkedin.com/jobs/view/960002">Visual Designer</a><p>Paytm · Pune, India</p>`,
        },
      ],
      {
        actor: 'webhook',
        runAiMatch: false,
        isGeminiReady: () => false,
        validateUrl: async () => {},
        checkCooldown: async () => ({ active: false, cooldownUntilIso: '', remainingSeconds: 0, reason: '' }),
        persistCooldown: async (m) => ({ active: false, cooldownUntilIso: '', remainingSeconds: 0, reason: m }),
        storeCandidate: async (candidate) => {
          if (candidate.jobUrl.includes('960002')) {
            throw new Error('Simulated DB transient error');
          }
          return {
            outcome: 'inserted',
            jobId: 1,
            title: candidate.title,
            companyName: candidate.companyName,
            sourceName: candidate.sourceName,
            sourceCategory: 'LinkedIn',
            regionBucket: 'India',
            matchScore: null,
            status: 'New',
            geminiCallsUsed: 0,
          };
        },
      },
    );

    assert.equal(res.ok, true);
    assert.equal(res.emailsProcessed, 2);
    assert.equal(res.emailsSucceeded, 1);
    assert.equal(res.emailsFailed, 1);
    assert.equal(res.emailResults[0].ok, true);
    assert.equal(res.emailResults[0].threadId, 't-ok-1');
    assert.equal(res.emailResults[1].ok, false);
    assert.equal(res.emailResults[1].threadId, 't-fail-2');
    assert.match(res.emailResults[1].error || '', /Simulated DB transient error/);
  });

  it('enforces webhook auth (503/401), rate limit (429), single & batch compatibility, and zero secret exposure over HTTP', async () => {
    const prevWebhookSecret = process.env['JOB_ALERT_WEBHOOK_SECRET'];
    const limiter = createWebhookRateLimiter(3, 60_000);

    let batchCalls = 0;
    let singleCalls = 0;

    const app = express();
    app.use(express.json({ limit: '5mb' }));
    app.use(
      '/api/job-assistant',
      createEmailAlertWebhookRouter({
        ensureInit: async () => {},
        recordAudit: async () => {},
        checkCooldown: async () => ({ active: false, cooldownUntilIso: '', remainingSeconds: 0, reason: '' }),
        persistCooldown: async (m) => ({ active: false, cooldownUntilIso: '', remainingSeconds: 0, reason: m }),
        isGeminiReady: () => false,
        webhookLimiter: limiter,
        ingestBatch: async (emails) => {
          batchCalls += 1;
          return {
            ok: true,
            emailsProcessed: emails.length,
            emailsSucceeded: emails.length,
            emailsFailed: 0,
            emailResults: emails.map((e, index) => ({
              index,
              messageId: e.messageId,
              threadId: e.threadId,
              ok: true,
              detectedPlatform: 'LinkedIn Job Alert',
              parsed: 1,
              inserted: 1,
              duplicates: 0,
              expired: 0,
              locationExcluded: 0,
              geminiCallsUsed: 0,
              aiAttemptsUsed: 0,
              parseErrors: [],
              matchingResults: [],
            })),
            parsed: emails.length,
            inserted: emails.length,
            duplicates: 0,
            expired: 0,
            locationExcluded: 0,
            geminiCallsUsed: 0,
            aiAttemptsUsed: 0,
            aiQuotaExhausted: false,
            cooldownActive: false,
            cooldownPersisted: false,
            cooldownUntil: '',
            aiNotice: '',
            parseErrors: [],
            matchingResults: [],
          };
        },
        ingestSingle: async (candidates) => {
          singleCalls += 1;
          return {
            inserted: candidates.length,
            duplicates: 0,
            expired: 0,
            locationExcluded: 0,
            aiAttemptsUsed: 0,
            geminiCallsUsed: 0,
            aiQuotaExhausted: false,
            cooldownActive: false,
            cooldownPersisted: false,
            cooldownUntil: '',
            aiNotice: '',
            insertedJobIds: [],
            matchingResults: [],
            parseErrors: [],
          };
        },
      }),
    );

    const server = await new Promise<import('node:http').Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      const baseUrl = `http://127.0.0.1:${address.port}/api/job-assistant`;
      const secretValue = 'super-secret-webhook-value-test-only';

      // 1. Missing server secret -> 503 fail closed (does not burn rate limit slots below? Wait: middleware runs before auth; keep total checks cleanly ordered)
      delete process.env['JOB_ALERT_WEBHOOK_SECRET'];
      const rMissingSecret = await fetch(`${baseUrl}/ingest/email-alert-webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-webhook-secret': secretValue },
        body: JSON.stringify({ emails: [] }),
      });
      assert.equal(rMissingSecret.status, 503);
      const rMissingText = await rMissingSecret.text();
      assert.ok(!rMissingText.includes(secretValue));

      // 2. Wrong secret -> 401
      process.env['JOB_ALERT_WEBHOOK_SECRET'] = secretValue;
      const rWrongSecret = await fetch(`${baseUrl}/ingest/email-alert-webhook/batch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-webhook-secret': 'wrong-secret' },
        body: JSON.stringify({ emails: [] }),
      });
      assert.equal(rWrongSecret.status, 401);
      const rWrongText = await rWrongSecret.text();
      assert.ok(!rWrongText.includes(secretValue));

      // 3. Valid single-email payload (backwards compatibility) -> 200
      const rSingle = await fetch(`${baseUrl}/ingest/email-alert-webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-webhook-secret': secretValue },
        body: JSON.stringify({
          from: 'LinkedIn <jobs-noreply@linkedin.com>',
          subject: 'Your saved job',
          html: '<a href="https://www.linkedin.com/jobs/view/970001">Designer</a><p>Razorpay · Bengaluru, India</p>',
        }),
      });
      assert.equal(rSingle.status, 200);
      const singleJson = (await rSingle.json()) as Record<string, unknown>;
      assert.equal(singleJson['ok'], true);
      assert.equal(singleCalls, 1);

      // 4. Excessive requests exceed webhook rate limit (limit = 3 above -> 4th request returns 429)
      const r429 = await fetch(`${baseUrl}/ingest/email-alert-webhook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-webhook-secret': secretValue },
        body: JSON.stringify({ emails: [] }),
      });
      assert.equal(r429.status, 429);
      const r429Json = (await r429.json()) as Record<string, unknown>;
      assert.match(String(r429Json['error'] || ''), /too many webhook requests/i);

      // Fresh router with higher limit for batch + oversized validation checks
      const batchApp = express();
      batchApp.use(express.json({ limit: '5mb' }));
      batchApp.use(
        '/api/job-assistant',
        createEmailAlertWebhookRouter({
          ensureInit: async () => {},
          recordAudit: async () => {},
          checkCooldown: async () => ({ active: false, cooldownUntilIso: '', remainingSeconds: 0, reason: '' }),
          persistCooldown: async (m) => ({ active: false, cooldownUntilIso: '', remainingSeconds: 0, reason: m }),
          isGeminiReady: () => false,
          webhookLimiter: createWebhookRateLimiter(20, 60_000),
          ingestBatch: async (emails) => {
            batchCalls += 1;
            return {
              ok: true,
              emailsProcessed: emails.length,
              emailsSucceeded: emails.length,
              emailsFailed: 0,
              emailResults: emails.map((e, index) => ({
                index,
                messageId: e.messageId,
                threadId: e.threadId,
                ok: true,
                detectedPlatform: 'LinkedIn Job Alert',
                parsed: 1,
                inserted: 1,
                duplicates: 0,
                expired: 0,
                locationExcluded: 0,
                geminiCallsUsed: 0,
                aiAttemptsUsed: 0,
                parseErrors: [],
                matchingResults: [],
              })),
              parsed: emails.length,
              inserted: emails.length,
              duplicates: 0,
              expired: 0,
              locationExcluded: 0,
              geminiCallsUsed: 0,
              aiAttemptsUsed: 0,
              aiQuotaExhausted: false,
              cooldownActive: false,
              cooldownPersisted: false,
              cooldownUntil: '',
              aiNotice: '',
              parseErrors: [],
              matchingResults: [],
            };
          },
        }),
      );

      const batchServer = await new Promise<import('node:http').Server>((resolve) => {
        const s = batchApp.listen(0, '127.0.0.1', () => resolve(s));
      });
      try {
        const bAddr = batchServer.address();
        assert.ok(bAddr && typeof bAddr === 'object');
        const bUrl = `http://127.0.0.1:${bAddr.port}/api/job-assistant`;

        // Valid batch payload on /ingest/email-alert-webhook -> 200
        const rBatch1 = await fetch(`${bUrl}/ingest/email-alert-webhook`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-webhook-secret': secretValue },
          body: JSON.stringify({
            emails: [
              { messageId: 'm1', threadId: 't1', html: 'a' },
              { messageId: 'm2', threadId: 't2', html: 'b' },
            ],
          }),
        });
        assert.equal(rBatch1.status, 200);
        const batchJson1 = (await rBatch1.json()) as Record<string, unknown>;
        assert.equal(batchJson1['ok'], true);
        assert.equal(batchJson1['emailsProcessed'], 2);

        // Valid batch payload on /ingest/email-alert-webhook/batch -> 200
        const rBatch2 = await fetch(`${bUrl}/ingest/email-alert-webhook/batch`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', Authorization: `Bearer ${secretValue}` },
          body: JSON.stringify({
            emails: [{ messageId: 'm3', threadId: 't3', html: 'c' }],
          }),
        });
        assert.equal(rBatch2.status, 200);
        assert.equal(batchCalls, 2);

        // Over-limit batch (> 50 emails) -> 400
        const rTooMany = await fetch(`${bUrl}/ingest/email-alert-webhook/batch`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-webhook-secret': secretValue },
          body: JSON.stringify({
            emails: Array.from({ length: MAX_EMAILS_PER_WEBHOOK_BATCH + 1 }, (_, i) => ({ messageId: `m-${i}` })),
          }),
        });
        assert.equal(rTooMany.status, 400);
      } finally {
        await new Promise<void>((resolve) => batchServer.close(() => resolve()));
      }
    } finally {
      if (prevWebhookSecret === undefined) {
        delete process.env['JOB_ALERT_WEBHOOK_SECRET'];
      } else {
        process.env['JOB_ALERT_WEBHOOK_SECRET'] = prevWebhookSecret;
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('exports cooldown persistence helpers and redacts credentials safely', () => {
    assert.equal(typeof getActiveGeminiCooldown, 'function');
    assert.equal(typeof recordGeminiQuotaCooldown, 'function');
    assert.equal(typeof clearGeminiQuotaCooldown, 'function');
    const redacted = sanitizeAiErrorMessage(
      'Error 401 api_key=AIzaSyTest1234567890abcdef token=secret_abc Authorization: Bearer my-jwt-token',
    );
    assert.ok(!redacted.includes('AIzaSyTest'));
    assert.ok(!redacted.includes('secret_abc'));
    assert.ok(!redacted.includes('my-jwt-token'));
  });
});

interface FakeAppsScriptMessage {
  id: string;
  from: string;
  subject: string;
  body: string;
  plainBody: string;
}

interface FakeAppsScriptThread {
  id: string;
  messages: FakeAppsScriptMessage[];
}

function runGmailAppsScriptInVm(opts: {
  threads: FakeAppsScriptThread[];
  onFetch: (
    url: string,
    params: { payload: string; headers: Record<string, string> },
  ) => { code: number; body: unknown };
}) {
  const labeledThreads: string[] = [];
  const logs: string[] = [];
  const fetchCalls: Array<{ url: string; payload: string; payloadBytes: number }> = [];
  const processedLabel = { name: 'JobAssistant/Processed' };

  const fakeThreads = opts.threads.map((t) => ({
    getId: () => t.id,
    getMessages: () =>
      t.messages.map((m) => ({
        getId: () => m.id,
        getFrom: () => m.from,
        getSubject: () => m.subject,
        getBody: () => m.body,
        getPlainBody: () => m.plainBody,
      })),
    addLabel: (lbl: { name: string }) => {
      if (lbl === processedLabel) {
        labeledThreads.push(t.id);
      }
    },
  }));

  const sandbox = {
    Logger: {
      log: (msg: string) => logs.push(String(msg)),
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k: string) =>
          k === 'WEBHOOK_URL'
            ? 'https://example.run.app/api/job-assistant/ingest/email-alert-webhook'
            : 'test-webhook-secret',
      }),
    },
    Utilities: {
      newBlob: (str: string) => ({
        getBytes: () => Buffer.from(str, 'utf8'),
      }),
    },
    GmailApp: {
      getUserLabelByName: () => processedLabel,
      createLabel: () => processedLabel,
      search: () => fakeThreads,
    },
    UrlFetchApp: {
      fetch: (url: string, params: { payload: string; headers: Record<string, string> }) => {
        fetchCalls.push({
          url,
          payload: params.payload,
          payloadBytes: Buffer.byteLength(params.payload, 'utf8'),
        });
        const response = opts.onFetch(url, params);
        return {
          getResponseCode: () => response.code,
          getContentText: () =>
            typeof response.body === 'string' ? response.body : JSON.stringify(response.body),
        };
      },
    },
  };

  const script = new vm.Script(`${GMAIL_BATCH_APPS_SCRIPT_TEMPLATE}\nforwardJobAlerts();`);
  script.runInNewContext(sandbox);

  return { labeledThreads, logs, fetchCalls };
}

function createInMemoryAuditTx() {
  const rows: Array<{
    id: number;
    eventType: string;
    actor: string;
    summary: string;
    detailsJson: string;
    createdAt: string;
  }> = [];
  let nextId = 1;
  const advisoryLocks: unknown[] = [];

  const tx = {
    execute: async (query: unknown) => {
      advisoryLocks.push(query);
      return { rows: [] };
    },
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            limit: async (limitCount: number) => {
              // Filter matches by inferring whether caller asked for lease or cooldown events
              const hasCooldown = rows.some(
                (r) => r.eventType === GEMINI_COOLDOWN_SET_EVENT || r.eventType === GEMINI_COOLDOWN_CLEARED_EVENT,
              );
              const hasLease = rows.some(
                (r) => r.eventType === GEMINI_LEASE_ACQUIRED_EVENT || r.eventType === GEMINI_LEASE_RELEASED_EVENT,
              );
              void hasCooldown;
              void hasLease;
              return [...rows].reverse().slice(0, limitCount);
            },
          }),
        }),
      }),
    }),
    insert: () => ({
      values: (vals: {
        eventType: string;
        actor: string;
        summary: string;
        detailsJson: string;
        createdAt: string;
      }) => {
        const record = {
          id: nextId++,
          eventType: vals.eventType,
          actor: vals.actor,
          summary: vals.summary,
          detailsJson: vals.detailsJson,
          createdAt: vals.createdAt,
        };
        rows.push(record);
        return {
          returning: async () => [{ id: record.id }],
        };
      },
    }),
  };

  return { tx, rows, advisoryLocks };
}

describe('Phase A.2 Reliability Fixes — Gmail Thread Integrity, Scheduler Budget Alignment, Concurrency & Error Safety', () => {
  it('Apps Script never submits or labels >40-message threads while cleanly processing independent smaller threads', () => {
    const oversizedThread: FakeAppsScriptThread = {
      id: 'thread-oversized-42',
      messages: Array.from({ length: 42 }, (_, i) => ({
        id: `big-msg-${i}`,
        from: 'LinkedIn <jobs-noreply@linkedin.com>',
        subject: 'Job alert',
        body: `<a href="https://www.linkedin.com/jobs/view/${10000 + i}">Designer ${i}</a>`,
        plainBody: `Designer ${i}`,
      })),
    };
    const smallThread: FakeAppsScriptThread = {
      id: 'thread-small-2',
      messages: [
        {
          id: 'small-msg-1',
          from: 'LinkedIn <jobs-noreply@linkedin.com>',
          subject: 'Saved job',
          body: '<a href="https://www.linkedin.com/jobs/view/20001">Graphic Designer</a>',
          plainBody: 'Graphic Designer',
        },
        {
          id: 'small-msg-2',
          from: 'Naukri <alerts@naukri.com>',
          subject: 'Job alert',
          body: '<a href="https://www.naukri.com/jd/visual-designer-20002">Visual Designer</a>',
          plainBody: 'Visual Designer',
        },
      ],
    };

    const run = runGmailAppsScriptInVm({
      threads: [oversizedThread, smallThread],
      onFetch: (_url, params) => {
        const parsed = JSON.parse(params.payload) as {
          emails: Array<{ messageId: string; threadId: string }>;
        };
        assert.equal(parsed.emails.length, 2);
        assert.ok(parsed.emails.every((e) => e.threadId === 'thread-small-2'));
        return {
          code: 200,
          body: {
            ok: true,
            emailsProcessed: parsed.emails.length,
            emailsSucceeded: parsed.emails.length,
            inserted: 2,
            geminiCallsUsed: 2,
            emailResults: parsed.emails.map((e, index) => ({
              index,
              messageId: e.messageId,
              threadId: e.threadId,
              ok: true,
            })),
          },
        };
      },
    });

    assert.equal(run.fetchCalls.length, 1);
    assert.deepEqual(run.labeledThreads, ['thread-small-2']);
    assert.ok(!run.labeledThreads.includes('thread-oversized-42'));
  });

  it('Apps Script includes only complete threads within 40-message limit and matches per-messageId before labeling', () => {
    const t1: FakeAppsScriptThread = {
      id: 'thread-1',
      messages: Array.from({ length: 25 }, (_, i) => ({
        id: `t1-m-${i}`,
        from: 'LinkedIn <jobs-noreply@linkedin.com>',
        subject: 'Job alert',
        body: `<a href="https://www.linkedin.com/jobs/view/${31000 + i}">Designer</a>`,
        plainBody: 'Designer',
      })),
    };
    const t2: FakeAppsScriptThread = {
      id: 'thread-2',
      messages: Array.from({ length: 14 }, (_, i) => ({
        id: `t2-m-${i}`,
        from: 'LinkedIn <jobs-noreply@linkedin.com>',
        subject: 'Job alert',
        body: `<a href="https://www.linkedin.com/jobs/view/${32000 + i}">Designer</a>`,
        plainBody: 'Designer',
      })),
    };
    // Adding t3 (3 msgs) to 25 + 14 = 39 would exceed 40 -> t3 must be completely omitted
    const t3: FakeAppsScriptThread = {
      id: 'thread-3',
      messages: Array.from({ length: 3 }, (_, i) => ({
        id: `t3-m-${i}`,
        from: 'LinkedIn <jobs-noreply@linkedin.com>',
        subject: 'Job alert',
        body: `<a href="https://www.linkedin.com/jobs/view/${33000 + i}">Designer</a>`,
        plainBody: 'Designer',
      })),
    };

    const run = runGmailAppsScriptInVm({
      threads: [t1, t2, t3],
      onFetch: (_url, params) => {
        const parsed = JSON.parse(params.payload) as {
          emails: Array<{ messageId: string; threadId: string }>;
        };
        assert.equal(parsed.emails.length, 39);
        assert.ok(!parsed.emails.some((e) => e.threadId === 'thread-3'));

        // Simulate 1 failed message inside thread-2; thread-1 succeeds completely
        return {
          code: 200,
          body: {
            ok: true,
            emailsProcessed: parsed.emails.length,
            emailsSucceeded: parsed.emails.length - 1,
            inserted: 10,
            geminiCallsUsed: 8,
            emailResults: parsed.emails.map((e, index) => ({
              index,
              messageId: e.messageId,
              threadId: e.threadId,
              ok: e.messageId !== 't2-m-5',
              error: e.messageId === 't2-m-5' ? 'Simulated transient failure' : undefined,
            })),
          },
        };
      },
    });

    assert.deepEqual(run.labeledThreads, ['thread-1']);
    assert.ok(!run.labeledThreads.includes('thread-2'));
    assert.ok(!run.labeledThreads.includes('thread-3'));
  });

  it('Apps Script enforces safe <5 MB byte ceiling and never labels any thread on HTTP 413, 429, 500, or 503', () => {
    const hugeHtml = '<p>' + 'X'.repeat(3_700_000) + '</p>';
    const hugeThread: FakeAppsScriptThread = {
      id: 'thread-huge-bytes',
      messages: [
        {
          id: 'huge-1',
          from: 'LinkedIn <jobs-noreply@linkedin.com>',
          subject: 'Large alert',
          body: hugeHtml,
          plainBody: 'Large alert plain',
        },
      ],
    };
    const stripTextThread: FakeAppsScriptThread = {
      id: 'thread-strip-plain',
      messages: [
        {
          id: 'strip-1',
          from: 'LinkedIn <jobs-noreply@linkedin.com>',
          subject: 'Medium alert',
          body: '<a href="https://www.linkedin.com/jobs/view/40001">Designer</a>' + 'A'.repeat(2_200_000),
          plainBody: 'B'.repeat(2_000_000),
        },
      ],
    };

    const byteRun = runGmailAppsScriptInVm({
      threads: [hugeThread, stripTextThread],
      onFetch: (_url, params) => {
        const parsed = JSON.parse(params.payload) as {
          emails: Array<{ messageId: string; threadId: string; text: string }>;
        };
        assert.equal(parsed.emails.length, 1);
        assert.equal(parsed.emails[0].threadId, 'thread-strip-plain');
        assert.equal(parsed.emails[0].text, '');
        return {
          code: 200,
          body: {
            ok: true,
            emailsProcessed: 1,
            emailsSucceeded: 1,
            inserted: 1,
            geminiCallsUsed: 1,
            emailResults: [{ index: 0, messageId: 'strip-1', threadId: 'thread-strip-plain', ok: true }],
          },
        };
      },
    });

    assert.equal(byteRun.fetchCalls.length, 1);
    assert.ok(byteRun.fetchCalls[0].payloadBytes < 5_000_000);
    assert.deepEqual(byteRun.labeledThreads, ['thread-strip-plain']);

    for (const statusCode of [413, 429, 500, 503]) {
      const errorRun = runGmailAppsScriptInVm({
        threads: [
          {
            id: 'thread-retryable',
            messages: [
              {
                id: 'm-retry',
                from: 'LinkedIn <jobs-noreply@linkedin.com>',
                subject: 'Job alert',
                body: '<a href="https://www.linkedin.com/jobs/view/41001">Designer</a>',
                plainBody: 'Designer',
              },
            ],
          },
        ],
        onFetch: () => ({
          code: statusCode,
          body: { error: `HTTP ${statusCode}` },
        }),
      });
      assert.deepEqual(errorRun.labeledThreads, []);
    }
  });

  it('scheduler obeys active Gemini cooldown without calling Gemini while still saving eligible India jobs as New', async () => {
    const savedRows: Array<{ title: string; runAiMatch: boolean }> = [];
    let backlogScoreCalls = 0;

    const result = await runDiscoveryAndMatchingCycle('scheduled', {
      ensureInitialized: async () => {},
      isGeminiConfigured: () => true,
      acquireAdvisoryLock: async () => ({ acquired: true, release: async () => {} }),
      getScheduleIntervalMinutes: async () => 120,
      checkGeminiCooldown: async () => ({
        active: true,
        cooldownUntilIso: '2026-12-13T02:00:00Z',
        remainingSeconds: 1800,
        reason: '429 RESOURCE_EXHAUSTED',
        latestEventId: 42,
      }),
      acquireGeminiLease: async () => {
        throw new Error('Should not acquire Gemini lease when cooldown is already active');
      },
      getUnscoredIndiaBacklogJobs: async () => [makeBacklogRow(1)],
      scoreBacklogJob: async () => {
        backlogScoreCalls += 1;
        return { scored: true, matchScore: 90, isRelevant: true, status: 'Matched' };
      },
      getEnabledSources: async () => [
        {
          id: 1,
          name: 'Greenhouse India Feed',
          sourceType: 'greenhouse_api',
          endpointUrl: 'https://boards-api.greenhouse.io/v1/boards/demo/jobs',
          configJson: '{}',
        },
      ],
      fetchFromPermittedSource: async () => ({
        candidates: [
          {
            externalId: 'gh-cd-1',
            companyName: 'Razorpay',
            title: 'Senior Graphic Designer',
            jobUrl: 'https://boards.greenhouse.io/razorpay/jobs/101',
            location: 'Bengaluru, India',
            workMode: 'Hybrid',
            salaryInfo: '',
            experienceRequired: '5+ yrs',
            postedAt: '2026-12-12T00:00:00Z',
            expiresAt: '',
            descriptionText: 'Graphic Designer in Bengaluru, India.',
            sourceName: 'Greenhouse India Feed',
            sourceCategory: 'Company Careers',
            sourcePriority: 3,
            sourceId: 1,
          },
        ],
      }),
      markSourceChecked: async () => {},
      storeCandidateAndMatch: async (candidate, opts) => {
        savedRows.push({ title: candidate.title, runAiMatch: Boolean(opts?.runAiMatch) });
        return {
          outcome: 'inserted',
          jobId: 901,
          title: candidate.title,
          companyName: candidate.companyName,
          sourceName: candidate.sourceName,
          sourceCategory: 'Company Careers',
          regionBucket: 'India',
          matchScore: null,
          isRelevant: null,
          status: 'New',
          geminiCallsUsed: 0,
        };
      },
      insertSchedulerLog: async () => {},
      updateIntegrationRunTimestamps: async () => {},
      recordAuditLog: async () => {},
    });

    assert.equal(backlogScoreCalls, 0);
    assert.equal(savedRows.length, 1);
    assert.equal(savedRows[0].runAiMatch, false);
    assert.equal(result.jobsFound, 1);
    assert.equal(result.matchesCreated, 0);
    assert.equal(result.geminiCallsUsed, 0);
    assert.equal(result.cooldownActive, true);
  });

  it('scheduler shares an 8-call GeminiCallBudget across backlog + new discovery jobs (analyze + prepare combined)', async () => {
    let totalAnalyzeCalls = 0;
    let totalPrepareCalls = 0;
    const savedStatuses: string[] = [];

    const backlogJobs = [makeBacklogRow(1), makeBacklogRow(2)]; // 2 high matches => 4 calls (2 analyze + 2 prepare)
    const sourceCandidates: DiscoveredCandidate[] = Array.from({ length: 4 }, (_, i) => ({
      externalId: `sched-job-${i + 1}`,
      companyName: 'Paytm',
      title: `Visual Designer ${i + 1}`,
      jobUrl: `https://boards.greenhouse.io/paytm/jobs/${700 + i}`,
      location: 'Bengaluru, India',
      workMode: 'Hybrid',
      salaryInfo: '',
      experienceRequired: '5+ yrs',
      postedAt: '2026-12-12T00:00:00Z',
      expiresAt: '',
      descriptionText: 'Visual Designer in Bengaluru, India.',
      sourceName: 'Greenhouse Paytm',
      sourceCategory: 'Company Careers',
      sourcePriority: 3,
      sourceId: 1,
    }));

    let leaseReleased = false;
    const result = await runDiscoveryAndMatchingCycle('scheduled', {
      ensureInitialized: async () => {},
      isGeminiConfigured: () => true,
      acquireAdvisoryLock: async () => ({ acquired: true, release: async () => {} }),
      getScheduleIntervalMinutes: async () => 120,
      checkGeminiCooldown: async () => ({
        active: false,
        cooldownUntilIso: '',
        remainingSeconds: 0,
        reason: '',
        latestEventId: 10,
      }),
      acquireGeminiLease: async () => ({
        acquired: true,
        leaseId: 'sched-lease-1',
        holder: 'scheduler',
        expiresAtIso: '2026-12-13T01:00:00Z',
        release: async () => {
          leaseReleased = true;
        },
      }),
      getUnscoredIndiaBacklogJobs: async () => backlogJobs,
      scoreBacklogJob: async (_job, opts) => {
        const b = opts.aiBudget!;
        let calls = 0;
        if (b.usedCalls < b.maxCalls) {
          b.usedCalls += 1;
          totalAnalyzeCalls += 1;
          calls += 1;
        }
        if (b.usedCalls < b.maxCalls) {
          b.usedCalls += 1;
          totalPrepareCalls += 1;
          calls += 1;
        }
        return {
          scored: calls > 0,
          matchScore: 91,
          isRelevant: true,
          status: 'Awaiting Approval',
          geminiCallsUsed: calls,
        };
      },
      getEnabledSources: async () => [
        {
          id: 1,
          name: 'Greenhouse Paytm',
          sourceType: 'greenhouse_api',
          endpointUrl: 'https://boards-api.greenhouse.io/v1/boards/paytm/jobs',
          configJson: '{}',
        },
      ],
      fetchFromPermittedSource: async () => ({ candidates: sourceCandidates }),
      markSourceChecked: async () => {},
      storeCandidateAndMatch: async (candidate, opts) => {
        const b = opts?.aiBudget;
        let calls = 0;
        let status = 'New';
        let matchScore: number | null = null;
        if (opts?.runAiMatch && b && b.usedCalls < b.maxCalls) {
          b.usedCalls += 1;
          totalAnalyzeCalls += 1;
          calls += 1;
          matchScore = 90;
          status = 'Awaiting Approval';
          if (b.usedCalls < b.maxCalls) {
            b.usedCalls += 1;
            totalPrepareCalls += 1;
            calls += 1;
          }
        }
        savedStatuses.push(status);
        return {
          outcome: 'inserted',
          jobId: 800 + savedStatuses.length,
          title: candidate.title,
          companyName: candidate.companyName,
          sourceName: candidate.sourceName,
          sourceCategory: 'Company Careers',
          regionBucket: 'India',
          matchScore,
          isRelevant: matchScore !== null ? true : null,
          status,
          geminiCallsUsed: calls,
        };
      },
      insertSchedulerLog: async () => {},
      updateIntegrationRunTimestamps: async () => {},
      recordAuditLog: async () => {},
    });

    assert.equal(leaseReleased, true);
    assert.equal(totalAnalyzeCalls + totalPrepareCalls, 8);
    assert.equal(result.geminiCallsUsed, 8);
    // 2 backlog (4 calls) + 2 source high-matches (4 calls) = 8; remaining 2 source jobs saved as New
    assert.deepEqual(savedStatuses, ['Awaiting Approval', 'Awaiting Approval', 'New', 'New']);
  });

  it('scheduler persists cooldown with expectedMaxEventId on quota error and leaves remaining jobs as New', async () => {
    let persistCalls = 0;
    let persistedExpectedId: number | undefined;
    const savedAiFlags: boolean[] = [];

    const result = await runDiscoveryAndMatchingCycle('scheduled', {
      ensureInitialized: async () => {},
      isGeminiConfigured: () => true,
      acquireAdvisoryLock: async () => ({ acquired: true, release: async () => {} }),
      getScheduleIntervalMinutes: async () => 120,
      checkGeminiCooldown: async () => ({
        active: false,
        cooldownUntilIso: '',
        remainingSeconds: 0,
        reason: '',
        latestEventId: 77,
      }),
      persistGeminiCooldown: async (errMsg, opts) => {
        persistCalls += 1;
        persistedExpectedId = opts?.expectedMaxEventId;
        assert.ok(!errMsg.includes('AIzaSySchedulerSecret'));
        return {
          active: true,
          cooldownUntilIso: '2026-12-13T01:30:00Z',
          remainingSeconds: 1800,
          reason: sanitizeAiErrorMessage(errMsg),
          persisted: true,
        };
      },
      acquireGeminiLease: async () => ({
        acquired: true,
        leaseId: 'sched-quota-lease',
        holder: 'scheduler',
        expiresAtIso: '2026-12-13T01:00:00Z',
        release: async () => {},
      }),
      getUnscoredIndiaBacklogJobs: async () => [makeBacklogRow(1), makeBacklogRow(2)],
      scoreBacklogJob: async (_job, opts) => {
        if (opts.aiBudget) opts.aiBudget.usedCalls += 1;
        return {
          scored: false,
          matchScore: null,
          isRelevant: null,
          status: 'New',
          aiError: '429 RESOURCE_EXHAUSTED api_key=AIzaSySchedulerSecret123456',
          geminiCallsUsed: 1,
        };
      },
      getEnabledSources: async () => [
        {
          id: 1,
          name: 'Greenhouse Source',
          sourceType: 'greenhouse_api',
          endpointUrl: 'https://boards-api.greenhouse.io/v1/boards/demo/jobs',
          configJson: '{}',
        },
      ],
      fetchFromPermittedSource: async () => ({
        candidates: [
          {
            externalId: 'src-q-1',
            companyName: 'Meesho',
            title: 'Brand Designer',
            jobUrl: 'https://boards.greenhouse.io/meesho/jobs/901',
            location: 'Bengaluru, India',
            workMode: 'Hybrid',
            salaryInfo: '',
            experienceRequired: '4+ yrs',
            postedAt: '2026-12-12T00:00:00Z',
            expiresAt: '',
            descriptionText: 'Brand Designer in Bengaluru, India.',
            sourceName: 'Greenhouse Source',
            sourceCategory: 'Company Careers',
            sourcePriority: 3,
            sourceId: 1,
          },
        ],
      }),
      markSourceChecked: async () => {},
      storeCandidateAndMatch: async (candidate, opts) => {
        savedAiFlags.push(Boolean(opts?.runAiMatch));
        return {
          outcome: 'inserted',
          jobId: 901,
          title: candidate.title,
          companyName: candidate.companyName,
          sourceName: candidate.sourceName,
          sourceCategory: 'Company Careers',
          regionBucket: 'India',
          matchScore: null,
          status: 'New',
          geminiCallsUsed: 0,
        };
      },
      insertSchedulerLog: async () => {},
      updateIntegrationRunTimestamps: async () => {},
      recordAuditLog: async () => {},
    });

    assert.equal(persistCalls, 1);
    assert.equal(persistedExpectedId, 77);
    assert.equal(result.cooldownActive, true);
    assert.equal(result.cooldownPersisted, true);
    assert.equal(result.geminiCallsUsed, 1);
    assert.deepEqual(savedAiFlags, [false]);
    assert.ok(!(result.errorDetail || '').includes('AIzaSySchedulerSecret'));
  });

  it('DB lease prevents concurrent webhook batch & scheduler runs from overlapping Gemini calls, expires stale leases, and fails closed on DB error', async () => {
    const { tx, advisoryLocks } = createInMemoryAuditTx();
    const baseMs = Date.parse('2026-12-13T00:00:00Z');

    // Acquire lease for webhook
    const lease1 = await tryAcquireGeminiLeaseInTransaction(
      tx as unknown as Parameters<typeof tryAcquireGeminiLeaseInTransaction>[0],
      { actor: 'webhook', ttlSeconds: 120, nowMs: baseMs, leaseId: 'lease-1' },
    );
    assert.equal(lease1.acquired, true);
    assert.equal(advisoryLocks.length, 1);

    // Concurrent scheduler attempt inside TTL -> rejected cleanly
    const blocked = await tryAcquireGeminiLeaseInTransaction(
      tx as unknown as Parameters<typeof tryAcquireGeminiLeaseInTransaction>[0],
      { actor: 'scheduler', ttlSeconds: 120, nowMs: baseMs + 10_000, leaseId: 'lease-2' },
    );
    assert.equal(blocked.acquired, false);
    assert.equal(blocked.holder, 'webhook');

    // Explicit release allows next acquisition immediately
    const released = await releaseGeminiLeaseInTransaction(
      tx as unknown as Parameters<typeof releaseGeminiLeaseInTransaction>[0],
      'lease-1',
      'webhook',
      baseMs + 20_000,
    );
    assert.equal(released, true);

    const lease2 = await tryAcquireGeminiLeaseInTransaction(
      tx as unknown as Parameters<typeof tryAcquireGeminiLeaseInTransaction>[0],
      { actor: 'scheduler', ttlSeconds: 60, nowMs: baseMs + 25_000, leaseId: 'lease-2' },
    );
    assert.equal(lease2.acquired, true);

    // Crashed holder whose lease exceeded TTL -> new actor safely takes over after expiry
    const takeover = await tryAcquireGeminiLeaseInTransaction(
      tx as unknown as Parameters<typeof tryAcquireGeminiLeaseInTransaction>[0],
      { actor: 'webhook', ttlSeconds: 120, nowMs: baseMs + 95_000, leaseId: 'lease-3' },
    );
    assert.equal(takeover.acquired, true);

    // Integration with ingestEmailBatchWithBudget when lease is busy -> 0 Gemini calls, jobs saved as New
    let busyGeminiCalls = 0;
    const busyBatch = await ingestEmailBatchWithBudget(
      [
        {
          messageId: 'm-busy',
          threadId: 't-busy',
          from: 'LinkedIn <jobs-noreply@linkedin.com>',
          subject: 'Job alert',
          html: '<a href="https://www.linkedin.com/jobs/view/991001">Graphic Designer</a><p>Razorpay · Bengaluru, India</p>',
        },
      ],
      {
        actor: 'webhook',
        runAiMatch: true,
        isGeminiReady: () => true,
        validateUrl: async () => {},
        checkCooldown: async () => ({ active: false, cooldownUntilIso: '', remainingSeconds: 0, reason: '', latestEventId: 1 }),
        acquireLease: async () => ({
          acquired: false,
          leaseId: '',
          holder: 'scheduler',
          expiresAtIso: '2026-12-13T00:02:00Z',
          release: async () => {},
        }),
        storeCandidate: async (candidate, opts) => {
          if (opts?.runAiMatch) busyGeminiCalls += 1;
          return {
            outcome: 'inserted',
            jobId: 1,
            title: candidate.title,
            companyName: candidate.companyName,
            sourceName: candidate.sourceName,
            sourceCategory: 'LinkedIn',
            regionBucket: 'India',
            matchScore: null,
            status: 'New',
            geminiCallsUsed: 0,
          };
        },
      },
    );
    assert.equal(busyGeminiCalls, 0);
    assert.equal(busyBatch.inserted, 1);
    assert.equal(busyBatch.geminiCallsUsed, 0);
    assert.match(busyBatch.aiNotice, /another gemini ai scoring run/i);

    // Fail-closed when lease acquisition encounters a DB error
    const schedulerBusy = await runDiscoveryAndMatchingCycle('scheduled', {
      ensureInitialized: async () => {},
      isGeminiConfigured: () => true,
      acquireAdvisoryLock: async () => ({ acquired: true, release: async () => {} }),
      getScheduleIntervalMinutes: async () => 120,
      checkGeminiCooldown: async () => ({ active: false, cooldownUntilIso: '', remainingSeconds: 0, reason: '', latestEventId: 1 }),
      acquireGeminiLease: async () => ({
        acquired: false,
        leaseId: '',
        holder: 'db_error',
        expiresAtIso: '',
        error: 'Database timeout',
        release: async () => {},
      }),
      getUnscoredIndiaBacklogJobs: async () => [makeBacklogRow(1)],
      scoreBacklogJob: async () => {
        throw new Error('Should not score when lease lock verification fails');
      },
      getEnabledSources: async () => [],
      insertSchedulerLog: async () => {},
      updateIntegrationRunTimestamps: async () => {},
      recordAuditLog: async () => {},
    });
    assert.equal(schedulerBusy.geminiCallsUsed, 0);
    assert.match(schedulerBusy.errorDetail || '', /cross-request ai lock/i);
  });

  it('prevents stale in-flight quota errors from overwriting owner cooldown reset and surfaces DB persistence failures truthfully', async () => {
    const { tx } = createInMemoryAuditTx();
    const t0 = Date.parse('2026-12-13T00:00:00Z');

    // Initial quota cooldown created at id=1
    const first = await recordGeminiQuotaCooldownInTransaction(
      tx as unknown as Parameters<typeof recordGeminiQuotaCooldownInTransaction>[0],
      '429 RESOURCE_EXHAUSTED',
      { actor: 'webhook', nowMs: t0 },
    );
    assert.equal(first.active, true);
    assert.equal(first.persisted, true);
    assert.equal(first.latestEventId, 1);

    // Concurrent older batch started BEFORE owner clicked Reset (captured expectedMaxEventId = 1)
    const staleBaselineId = 1;

    // Owner clicks Reset Gemini Cooldown (inserts gemini_cooldown_cleared at id=2)
    const clearId = await clearGeminiQuotaCooldownInTransaction(
      tx as unknown as Parameters<typeof clearGeminiQuotaCooldownInTransaction>[0],
      'owner',
      'Reset by owner',
      t0 + 5000,
    );
    assert.equal(clearId, 2);

    // Stale in-flight quota error finishes late -> MUST NOT re-activate cooldown
    const staleAttempt = await recordGeminiQuotaCooldownInTransaction(
      tx as unknown as Parameters<typeof recordGeminiQuotaCooldownInTransaction>[0],
      '429 RESOURCE_EXHAUSTED late',
      { actor: 'scheduler', expectedMaxEventId: staleBaselineId, nowMs: t0 + 6000 },
    );
    assert.equal(staleAttempt.active, false);
    assert.equal(staleAttempt.persisted, false);
    assert.equal(staleAttempt.skippedStaleReset, true);

    // Fresh request started AFTER reset (expectedMaxEventId = clearId) hits quota -> DOES persist new cooldown
    const freshAttempt = await recordGeminiQuotaCooldownInTransaction(
      tx as unknown as Parameters<typeof recordGeminiQuotaCooldownInTransaction>[0],
      '429 RESOURCE_EXHAUSTED fresh',
      { actor: 'webhook', expectedMaxEventId: clearId, nowMs: t0 + 10_000 },
    );
    assert.equal(freshAttempt.active, true);
    assert.equal(freshAttempt.persisted, true);
    assert.equal(GEMINI_CONTROL_ADVISORY_LOCK_ID, 95609);

    // If DB persistence fails during recordGeminiQuotaCooldown, log error & return persisted:false (never claim saved)
    const loggedErrors: string[] = [];
    mock.method(console, 'error', (...args: unknown[]) => {
      loggedErrors.push(args.map((a) => String(a)).join(' '));
    });
    mock.method(db, 'transaction', async () => {
      throw new Error('Simulated audit_logs write failure');
    });

    const failedPersist = await recordGeminiQuotaCooldown('429 RESOURCE_EXHAUSTED with key AIzaSySecretKey99999');
    assert.equal(failedPersist.active, false);
    assert.equal(failedPersist.persisted, false);
    assert.ok(!failedPersist.reason.includes('AIzaSySecretKey'));
    assert.match(failedPersist.reason, /database persistence failed/i);
    assert.ok(loggedErrors.some((line) => /Failed to persist Gemini quota cooldown/i.test(line)));
  });

  it('sanitizes Gemini error strings consistently so credentials never leak to owner responses', () => {
    const raw = '503 Service Unavailable calling Gemini api_key=AIzaSyOwnerLeak123456 with Authorization: Bearer topsecret.jwt.token';
    const clean = sanitizeAiErrorMessage(raw);
    assert.ok(!clean.includes('AIzaSyOwnerLeak'));
    assert.ok(!clean.includes('topsecret.jwt.token'));
    assert.ok(clean.includes('[REDACTED_KEY]') || clean.includes('[REDACTED_CREDENTIAL]'));
    assert.ok(clean.includes('[REDACTED]'));
  });
});


