import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import type { ClientRequest, IncomingMessage } from 'node:http';
import https from 'node:https';
import { afterEach, describe, it, mock } from 'node:test';
import {
  db,
  findMissingPhase1Sources,
  PHASE_1_DISCOVERY_SOURCES,
  PHASE_1_SEED_ADVISORY_LOCK_ID,
  seedPhase1SourcesInTransaction,
} from './db.ts';
import {
  classifySourceCategory,
  fetchFromPermittedSource,
  isBacklogJobEligibleForAiScoring,
  isRelevantDesignTitle,
  storeCandidateAndMatch,
  type DiscoveredCandidate,
  type EligibleBacklogJob,
} from './discovery.ts';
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
