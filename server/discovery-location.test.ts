import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import type { ClientRequest, IncomingMessage } from 'node:http';
import https from 'node:https';
import { afterEach, describe, it, mock } from 'node:test';
import {
  classifyRegionBucket,
  evaluateIndiaJobLocation,
  fetchFromPermittedSource,
  storeCandidateAndMatch,
} from './discovery.ts';

type MockIncomingResponse = IncomingMessage & {
  statusCode: number;
  headers: Record<string, string>;
  destroyed: boolean;
  resume: () => MockIncomingResponse;
  destroy: () => MockIncomingResponse;
};

function createMockJsonOrTextResponse(
  statusCode: number,
  contentType: string,
  body: string,
): MockIncomingResponse {
  const res = new EventEmitter() as MockIncomingResponse;
  res.statusCode = statusCode;
  res.headers = { 'content-type': contentType };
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
  return res;
}

type MockClientRequest = ClientRequest & {
  destroyed: boolean;
  end: () => MockClientRequest;
  destroy: (err?: Error) => MockClientRequest;
};

function mockOutboundHttp(contentType: string, body: string) {
  mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }] as unknown as never);
  mock.method(https, 'request', ((_opts: https.RequestOptions, cb?: (res: IncomingMessage) => void) => {
    const req = new EventEmitter() as MockClientRequest;
    req.destroyed = false;
    req.destroy = (err?: Error) => {
      req.destroyed = true;
      if (err) req.emit('error', err);
      return req;
    };
    req.end = () => {
      cb?.(createMockJsonOrTextResponse(200, contentType, body));
      return req;
    };
    return req;
  }) as unknown as typeof https.request);
}

afterEach(() => {
  mock.restoreAll();
});

describe('India-only job location filter rules', () => {
  it('includes physical India roles across cities and states', () => {
    const pune = evaluateIndiaJobLocation({
      location: 'Pune, Maharashtra, India',
      structuredLocation: 'Pune, Maharashtra, India',
      workMode: 'Hybrid',
      descriptionText: 'Join our creative team on-site 3 days a week.',
    });
    assert.equal(pune.eligible, true);
    assert.equal(pune.regionBucket, 'India');

    const bengaluru = evaluateIndiaJobLocation({
      location: 'Bengaluru',
      structuredLocation: 'Bengaluru',
      workMode: 'On-site',
      descriptionText: 'Presentation Designer role at our Koramangala studio.',
    });
    assert.equal(bengaluru.eligible, true);
    assert.equal(bengaluru.regionBucket, 'India');
  });

  it('includes remote roles ONLY when explicitly available to India residents', () => {
    const remoteIndia = evaluateIndiaJobLocation({
      location: 'Remote - India',
      structuredLocation: 'Remote - India',
      structuredRemote: true,
      workMode: 'Remote',
      descriptionText: 'Full-time Graphic Designer.',
    });
    assert.equal(remoteIndia.eligible, true);
    assert.equal(remoteIndia.regionBucket, 'India');

    const jsonLdApplicantReq = evaluateIndiaJobLocation({
      location: 'Remote',
      structuredLocation: 'Remote',
      structuredRemote: true,
      remoteEligibleLocations: ['IN'],
      workMode: 'Remote',
      descriptionText: 'Global product team.',
    });
    assert.equal(jsonLdApplicantReq.eligible, true);
    assert.equal(jsonLdApplicantReq.regionBucket, 'India');

    const explicitResidencyWorldwide = evaluateIndiaJobLocation({
      location: 'Worldwide',
      structuredLocation: 'Worldwide',
      structuredRemote: true,
      workMode: 'Remote',
      descriptionText: 'Fully remote position open to candidates residing in India.',
    });
    assert.equal(explicitResidencyWorldwide.eligible, true);
    assert.equal(explicitResidencyWorldwide.regionBucket, 'India');
  });

  it('excludes overseas on-site/hybrid roles even if description mentions India', () => {
    const london = evaluateIndiaJobLocation({
      location: 'London, UK',
      structuredLocation: 'London, UK',
      workMode: 'Hybrid',
      descriptionText: 'You will collaborate closely with our engineering hub in India.',
    });
    assert.equal(london.eligible, false);
    assert.equal(london.regionBucket, 'Outside India / Restricted');

    const indianaFalsePositive = evaluateIndiaJobLocation({
      location: 'Indianapolis, IN',
      structuredLocation: 'Indianapolis, IN',
      workMode: 'On-site',
      descriptionText: 'UI/UX Designer role at headquarters.',
    });
    assert.equal(indianaFalsePositive.eligible, false);
    assert.equal(indianaFalsePositive.regionBucket, 'Outside India / Restricted');

    const berlin = evaluateIndiaJobLocation({
      location: 'Berlin, Germany',
      structuredLocation: 'Berlin, Germany',
      workMode: 'On-site',
      descriptionText: 'Global design studio with clients in India and US.',
    });
    assert.equal(berlin.eligible, false);
  });

  it('excludes generic international remote roles lacking explicit India eligibility', () => {
    for (const loc of ['Worldwide', 'Anywhere', 'Global', 'Remote', 'APAC', 'EMEA', 'USA Only', 'Europe Only']) {
      const res = evaluateIndiaJobLocation({
        location: loc,
        structuredLocation: loc,
        structuredRemote: true,
        workMode: 'Remote',
        descriptionText: 'Brand and visual designer. Note: company has regional partners in India.',
      });
      assert.equal(res.eligible, false, `Expected "${loc}" without explicit India eligibility to be excluded`);
      assert.equal(res.regionBucket, 'Outside India / Restricted');
    }
  });

  it('respects explicit India exclusions and normalizes placeholder locations', () => {
    const excluded = evaluateIndiaJobLocation({
      location: 'Remote - India',
      workMode: 'Remote',
      descriptionText: 'Remote role (excluding India and Brazil due to payroll restrictions).',
    });
    assert.equal(excluded.eligible, false);
    assert.equal(excluded.regionBucket, 'Outside India / Restricted');

    assert.equal(
      classifyRegionBucket('Not specified', 'Remote', 'Fully remote role open to anyone.'),
      'Outside India / Restricted',
    );
  });

  it('rejects incidental India mentions in descriptions and missing/ambiguous locations', () => {
    const missingLocWithIndiaDesc = evaluateIndiaJobLocation({
      location: '',
      structuredLocation: '',
      workMode: 'On-site',
      title: 'Visual Designer',
      descriptionText: 'We partner with enterprise clients in India, Pune, and Bengaluru.',
    });
    assert.equal(missingLocWithIndiaDesc.eligible, false);
    assert.equal(missingLocWithIndiaDesc.regionBucket, 'Unclassified');

    const placeholderWithIndiaDesc = evaluateIndiaJobLocation({
      location: 'Not specified',
      workMode: 'Not specified',
      title: 'Creative Designer',
      descriptionText: 'Our parent group operates offices in Mumbai and India.',
    });
    assert.equal(placeholderWithIndiaDesc.eligible, false);

    const incidentalWorldwide = evaluateIndiaJobLocation({
      location: 'Worldwide',
      structuredLocation: 'Worldwide',
      structuredRemote: true,
      workMode: 'Remote',
      descriptionText: 'Our engineering subsidiary is located in India, and we are hiring in India for backend roles.',
    });
    assert.equal(incidentalWorldwide.eligible, false);
    assert.equal(incidentalWorldwide.regionBucket, 'Outside India / Restricted');
  });

  it('supports smaller Indian cities when structured location includes Indian state or country', () => {
    for (const loc of [
      'Satara, Maharashtra',
      'Tirupati, Andhra Pradesh',
      'Siliguri, West Bengal',
      'Kolhapur, India',
      'Kakinada, Andhra Pradesh, India',
    ]) {
      const res = evaluateIndiaJobLocation({
        location: loc,
        structuredLocation: loc,
        workMode: 'On-site',
        descriptionText: 'Creative & Presentation Designer.',
      });
      assert.equal(res.eligible, true, `Expected "${loc}" to be India-eligible`);
      assert.equal(res.regionBucket, 'India');
    }

    const mixedOverseasSuffix = evaluateIndiaJobLocation({
      location: 'Satara, Maharashtra, USA',
      structuredLocation: 'Satara, Maharashtra, USA',
      workMode: 'On-site',
      descriptionText: 'Visual Designer.',
    });
    assert.equal(mixedOverseasSuffix.eligible, false);
    assert.equal(mixedOverseasSuffix.regionBucket, 'Outside India / Restricted');
  });
});

describe('India-only enforcement across all permitted job feeds', () => {
  it('filters greenhouse_api using structured location and offices metadata', async () => {
    mockOutboundHttp(
      'application/json',
      JSON.stringify({
        jobs: [
          {
            id: 1,
            title: 'Senior Graphic Designer',
            absolute_url: 'https://boards.greenhouse.io/acme/jobs/1',
            location: { name: 'San Francisco, CA' },
            content: '<p>Works closely with teams in India and UK.</p>',
          },
          {
            id: 2,
            title: 'Visual Designer',
            absolute_url: 'https://boards.greenhouse.io/acme/jobs/2',
            location: { name: 'Bengaluru, India' },
            content: '<p>Brand and UI design.</p>',
          },
          {
            id: 3,
            title: 'Presentation Designer',
            absolute_url: 'https://boards.greenhouse.io/acme/jobs/3',
            location: { name: 'Remote' },
            offices: [{ location: 'Pune, India' }],
            content: '<p>Remote-friendly role.</p>',
          },
        ],
      }),
    );

    const res = await fetchFromPermittedSource({
      id: 10,
      name: 'Acme Greenhouse',
      sourceType: 'greenhouse_api',
      endpointUrl: 'https://boards-api.greenhouse.io/v1/boards/acme/jobs?content=true',
      configJson: '{}',
    });

    assert.equal(res.error, undefined);
    assert.deepEqual(
      res.candidates.map((c) => c.title),
      ['Visual Designer', 'Presentation Designer'],
    );
  });

  it('filters lever_api using structured location and workplaceType', async () => {
    mockOutboundHttp(
      'application/json',
      JSON.stringify([
        {
          id: 'l1',
          text: 'Creative Designer',
          hostedUrl: 'https://jobs.lever.co/acme/l1',
          workplaceType: 'hybrid',
          categories: { location: 'New York, NY', allLocations: ['New York, NY'] },
          descriptionPlain: 'Collaborate with our Pune, India studio.',
        },
        {
          id: 'l2',
          text: 'UI/UX Designer',
          hostedUrl: 'https://jobs.lever.co/acme/l2',
          workplaceType: 'remote',
          categories: { location: 'Remote', allLocations: ['Mumbai, India'] },
          descriptionPlain: 'Design product interfaces.',
        },
      ]),
    );

    const res = await fetchFromPermittedSource({
      id: 11,
      name: 'Acme Lever',
      sourceType: 'lever_api',
      endpointUrl: 'https://api.lever.co/v0/postings/acme?mode=json',
      configJson: '{}',
    });

    assert.equal(res.error, undefined);
    assert.deepEqual(
      res.candidates.map((c) => c.title),
      ['UI/UX Designer'],
    );
  });

  it('filters arbeitnow_api for India and India-remote roles only', async () => {
    mockOutboundHttp(
      'application/json',
      JSON.stringify({
        data: [
          {
            slug: 'design-berlin',
            company_name: 'Euro Studio',
            title: 'Senior Visual Designer',
            description: '<p>Creative design role</p>',
            remote: false,
            location: 'Berlin',
            url: 'https://arbeitnow.com/jobs/design-berlin',
          },
          {
            slug: 'design-pune',
            company_name: 'India Studio',
            title: 'Senior Visual Designer',
            description: '<p>Creative design role in Maharashtra</p>',
            remote: true,
            location: 'Pune, India',
            url: 'https://arbeitnow.com/jobs/design-pune',
          },
        ],
      }),
    );

    const res = await fetchFromPermittedSource({
      id: 12,
      name: 'Arbeitnow',
      sourceType: 'arbeitnow_api',
      endpointUrl: 'https://arbeitnow.com/api/job-board-api',
      configJson: '{}',
    });

    assert.equal(res.error, undefined);
    assert.deepEqual(
      res.candidates.map((c) => c.externalId),
      ['design-pune'],
    );
  });

  it('filters rss_atom items using structured location tags without false keyword matches', async () => {
    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:job="http://example.com/job">
        <channel>
          <item>
            <title>Graphic Designer</title>
            <link>https://jobs.example.com/1</link>
            <job:location>Austin, TX</job:location>
            <description>Our global organization serves customers across India and North America.</description>
          </item>
          <item>
            <title>Presentation Designer</title>
            <link>https://jobs.example.com/2</link>
            <job:location>Hyderabad, India</job:location>
            <description>Executive deck design role.</description>
          </item>
        </channel>
      </rss>`;
    mockOutboundHttp('application/rss+xml', rssXml);

    const res = await fetchFromPermittedSource({
      id: 13,
      name: 'Design RSS',
      sourceType: 'rss_atom',
      endpointUrl: 'https://jobs.example.com/feed.xml',
      configJson: '{}',
    });

    assert.equal(res.error, undefined);
    assert.deepEqual(
      res.candidates.map((c) => c.title),
      ['Presentation Designer'],
    );
  });

  it('filters career_page_feed JSON-LD using applicantLocationRequirements and jobLocation', async () => {
    const htmlWithUsRemoteJsonLd = `<html><body><script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'JobPosting',
      title: 'Senior Presentation Designer',
      hiringOrganization: { name: 'US Remote Co' },
      jobLocationType: 'TELECOMMUTE',
      applicantLocationRequirements: { '@type': 'Country', name: 'United States' },
      description: '<p>Remote design team with vendors in India.</p>',
    })}</script></body></html>`;
    mockOutboundHttp('text/html', htmlWithUsRemoteJsonLd);

    const excludedFeed = await fetchFromPermittedSource({
      id: 14,
      name: 'US Remote Careers',
      sourceType: 'career_page_feed',
      endpointUrl: 'https://usremote.example.com/jobs/1',
      configJson: '{}',
    });
    assert.equal(excludedFeed.error, undefined);
    assert.equal(excludedFeed.candidates.length, 0);

    mock.restoreAll();
    const htmlWithIndiaRemoteJsonLd = `<html><body><script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'JobPosting',
      title: 'Senior Presentation Designer',
      hiringOrganization: { name: 'Global Remote Co' },
      jobLocationType: 'TELECOMMUTE',
      applicantLocationRequirements: [{ '@type': 'Country', name: 'India' }],
      description: '<p>PowerPoint and Figma expert.</p>',
    })}</script></body></html>`;
    mockOutboundHttp('text/html', htmlWithIndiaRemoteJsonLd);

    const includedFeed = await fetchFromPermittedSource({
      id: 15,
      name: 'India Remote Careers',
      sourceType: 'career_page_feed',
      endpointUrl: 'https://indiaremote.example.com/jobs/2',
      configJson: '{}',
    });
    assert.equal(includedFeed.error, undefined);
    assert.equal(includedFeed.candidates.length, 1);
    assert.equal(includedFeed.candidates[0].title, 'Senior Presentation Designer');
  });

  it('rejects non-India candidates in storeCandidateAndMatch before any DB or Gemini calls', async () => {
    const res = await storeCandidateAndMatch(
      {
        externalId: 'us-role-1',
        companyName: 'Overseas Studio',
        title: 'Graphic Designer',
        jobUrl: 'https://example.com/jobs/us-role-1',
        location: 'San Francisco, CA',
        workMode: 'Hybrid',
        salaryInfo: '',
        experienceRequired: '5+ years',
        postedAt: '2026-12-01',
        expiresAt: '',
        descriptionText: 'Collaborate with contractors in India.',
        sourceName: 'Manual Job URL',
      },
      { runAiMatch: true, actor: 'owner', notifyWhatsApp: false },
    );

    assert.equal(res.outcome, 'location_excluded');
    assert.equal(res.regionBucket, 'Outside India / Restricted');
    assert.ok(res.locationReason && res.locationReason.length > 0);
  });
});
