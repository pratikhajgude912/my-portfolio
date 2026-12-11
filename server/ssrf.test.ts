import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import type { ClientRequest, IncomingMessage } from 'node:http';
import http from 'node:http';
import https from 'node:https';
import { afterEach, describe, it, mock } from 'node:test';
import {
  classifySourceCategory,
  fetchFromPermittedSource,
  fetchWithRetry,
  inspectManualJobUrl,
  parseEmailAlertContent,
} from './discovery.ts';
import {
  stripHtmlToText,
  buildPinnedLookup,
  DEFAULT_OUTBOUND_MAX_BYTES,
  DEFAULT_OUTBOUND_TIMEOUT_MS,
  isPrivateOrReservedIp,
  normalizeJobUrl,
  OutboundUrlBlockedError,
  ResponseTooLargeError,
  safeOutboundRequest,
  validateAndResolveOutboundUrl,
  validateOutboundUrl,
} from './security.ts';

type MockIncomingResponse = IncomingMessage & {
  statusCode: number;
  headers: Record<string, string>;
  destroyed: boolean;
  resume: () => MockIncomingResponse;
  destroy: () => MockIncomingResponse;
};

function createMockIncomingResponse(
  statusCode: number,
  headers: Record<string, string>,
  chunks: Array<Buffer | string>,
  options: { emitEnd?: boolean } = {},
): MockIncomingResponse {
  const res = new EventEmitter() as MockIncomingResponse;
  res.statusCode = statusCode;
  res.headers = headers;
  res.destroyed = false;
  res.resume = () => res;
  res.destroy = () => {
    res.destroyed = true;
    return res;
  };

  queueMicrotask(() => {
    for (const chunk of chunks) {
      if (res.destroyed) return;
      res.emit('data', typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    }
    if (!res.destroyed && options.emitEnd !== false) {
      res.emit('end');
    }
  });

  return res;
}

type MockClientRequest = ClientRequest & {
  destroyed: boolean;
  destroyError?: Error;
  end: () => MockClientRequest;
  destroy: (err?: Error) => MockClientRequest;
};

function createMockRequestStub(
  handler: (
    opts: https.RequestOptions,
    cb: (res: IncomingMessage) => void,
    req: MockClientRequest,
  ) => void,
  onRequestCreated?: (req: MockClientRequest, opts: https.RequestOptions) => void,
): typeof https.request {
  return ((opts: https.RequestOptions, cb?: (res: IncomingMessage) => void) => {
    const req = new EventEmitter() as MockClientRequest;
    req.destroyed = false;
    req.destroy = (err?: Error) => {
      req.destroyed = true;
      req.destroyError = err;
      if (err) req.emit('error', err);
      return req;
    };
    req.end = () => {
      if (cb) handler(opts, cb, req);
      return req;
    };
    onRequestCreated?.(req, opts);
    return req;
  }) as unknown as typeof https.request;
}

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

describe('SSRF URL, Port, Hostname & IP Blocklist Validation', () => {
  it('blocks non-HTTP(S) schemes and embedded credentials', async () => {
    const invalidUrls = [
      'file:///etc/passwd',
      'ftp://example.com/jobs.xml',
      'gopher://127.0.0.1:6379/_INFO',
      'javascript:alert(1)',
      'https://user:pass@example.com/jobs',
      'http://token@example.com/jobs',
    ];
    for (const u of invalidUrls) {
      await assert.rejects(() => validateOutboundUrl(u), OutboundUrlBlockedError, `Expected block for ${u}`);
    }
  });

  it('blocks arbitrary ports and scheme-mismatched ports while permitting standard 80/443', async () => {
    const blockedPortUrls = [
      'https://example.com:8443/jobs',
      'https://example.com:5432/',
      'http://example.com:3000/api',
      'http://example.com:6379/',
      'http://example.com:443/',
      'https://example.com:80/',
    ];
    for (const u of blockedPortUrls) {
      await assert.rejects(() => validateOutboundUrl(u), OutboundUrlBlockedError, `Expected port block for ${u}`);
    }

    const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const okHttps = await validateAndResolveOutboundUrl('https://example.com:443/jobs', publicLookup);
    assert.equal(okHttps.port, 443);
    const okHttp = await validateAndResolveOutboundUrl('http://example.com:80/jobs', publicLookup);
    assert.equal(okHttp.port, 80);
  });

  it('blocks localhost, trailing-dot, double-dot, single-label, and cloud metadata hostnames', async () => {
    const blockedHosts = [
      'http://localhost/admin',
      'http://localhost./admin',
      'https://sub.localhost/api',
      'https://example.com../jobs',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://metadata.google.internal./computeMetadata/v1/',
      'http://metadata/latest',
      'http://postgres/query',
      'http://internal-service.internal/',
      'http://printer.local/',
      'http://169.254.169.254/computeMetadata/v1/',
      'http://2852039166/computeMetadata/v1/', // decimal 169.254.169.254
      'http://0x7f000001/', // hex 127.0.0.1
    ];
    for (const u of blockedHosts) {
      await assert.rejects(() => validateOutboundUrl(u), OutboundUrlBlockedError, `Expected host block for ${u}`);
    }
  });

  it('blocks private, reserved, NAT64, 6to4, Teredo, multicast, and IPv4-mapped IPv6 addresses', async () => {
    const restrictedIps = [
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '192.0.2.1',
      '192.168.1.1',
      '198.18.0.1',
      '224.0.0.1',
      '::',
      '::1',
      '[::1]',
      'fe80::1',
      'fd00:ec2::254',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:169.254.169.254',
      '64:ff9b::127.0.0.1',
      '64:ff9b::7f00:1',
      '2002:7f00:1::',
      '2001::1',
    ];
    for (const ip of restrictedIps) {
      assert.equal(isPrivateOrReservedIp(ip), true, `Expected IP ${ip} to be blocked`);
    }

    const literalUrls = [
      'http://[::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[64:ff9b::7f00:1]/',
      'http://[fd00:ec2::254]/latest/meta-data/',
      'http://[ff02::1]/',
    ];
    for (const u of literalUrls) {
      await assert.rejects(() => validateOutboundUrl(u), OutboundUrlBlockedError, `Expected IPv6 URL block for ${u}`);
    }

    assert.equal(isPrivateOrReservedIp('93.184.216.34'), false);
    assert.equal(isPrivateOrReservedIp('2606:4700:4700::1111'), false);
  });

  it('blocks DNS responses that include any private/restricted record', async () => {
    await assert.rejects(
      () =>
        validateOutboundUrl('https://dual-dns.example.com/jobs', async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ]),
      OutboundUrlBlockedError,
    );
  });
});

describe('DNS Pinning, TLS, Header Sanitization & Transport Behavior', () => {
  it('validates buildPinnedLookup hostname mismatch, family selection, and safety re-check', async () => {
    const pinned = buildPinnedLookup('careers.example.com', [
      { address: '93.184.216.34', family: 4 },
      { address: '2606:4700:4700::1111', family: 6 },
    ]);

    // Hostname mismatch must reject
    await new Promise<void>((resolve, reject) => {
      pinned('evil.example.com', { all: true }, (err) => {
        try {
          assert.ok(err instanceof OutboundUrlBlockedError);
          assert.match(err.message, /hostname|host mismatch/i);
          resolve();
        } catch (assertionErr) {
          reject(assertionErr);
        }
      });
    });

    // IPv4 selection (numeric and object options)
    await new Promise<void>((resolve, reject) => {
      pinned('careers.example.com', 4 as unknown as Parameters<typeof pinned>[1], (err, addr, family) => {
        if (err) return reject(err);
        assert.equal(addr, '93.184.216.34');
        assert.equal(family, 4);
        resolve();
      });
    });
    await new Promise<void>((resolve, reject) => {
      pinned('careers.example.com', { family: 4 }, (err, addr, family) => {
        if (err) return reject(err);
        assert.equal(addr, '93.184.216.34');
        assert.equal(family, 4);
        resolve();
      });
    });

    // IPv6 selection
    await new Promise<void>((resolve, reject) => {
      pinned('careers.example.com', { family: 6 }, (err, addr, family) => {
        if (err) return reject(err);
        assert.equal(addr, '2606:4700:4700::1111');
        assert.equal(family, 6);
        resolve();
      });
    });

    // All addresses for Happy Eyeballs
    await new Promise<void>((resolve, reject) => {
      pinned('careers.example.com', { all: true }, (err, addresses) => {
        if (err) return reject(err);
        assert.deepEqual(addresses, [
          { address: '93.184.216.34', family: 4 },
          { address: '2606:4700:4700::1111', family: 6 },
        ]);
        resolve();
      });
    });

    // Fallback to available family when requested family is not present
    const v4Only = buildPinnedLookup('v4.example.com', [{ address: '93.184.216.34', family: 4 }]);
    await new Promise<void>((resolve, reject) => {
      v4Only('v4.example.com', { family: 6 }, (err, addr, family) => {
        if (err) return reject(err);
        assert.equal(addr, '93.184.216.34');
        assert.equal(family, 4);
        resolve();
      });
    });

    // Defense-in-depth private IP check inside buildPinnedLookup
    const badPinned = buildPinnedLookup('bad.example.com', [{ address: '127.0.0.1', family: 4 }]);
    await new Promise<void>((resolve, reject) => {
      badPinned('bad.example.com', {}, (err) => {
        try {
          assert.ok(err instanceof OutboundUrlBlockedError);
          resolve();
        } catch (assertionErr) {
          reject(assertionErr);
        }
      });
    });
  });

  it('pins DNS, keeps trailing-dot Host/SNI consistent, enforces TLS verification, and strips sensitive headers', async () => {
    let lookupCalls = 0;
    let capturedOpts = undefined as https.RequestOptions | undefined;

    mock.method(
      https,
      'request',
      createMockRequestStub((opts, cb) => {
        capturedOpts = opts;
        cb(createMockIncomingResponse(200, { 'content-type': 'application/json' }, ['{"jobs":[]}']));
      }),
    );

    const resp = await safeOutboundRequest('https://careers.example.com.:443/feed.json', {
      headers: {
        Accept: 'application/json',
        Authorization: 'Bearer should-be-stripped',
        'Proxy-Authorization': 'Basic should-be-stripped',
        Cookie: 'session=should-be-stripped',
        Cookie2: '$Version=1; session=should-be-stripped',
        Host: 'spoofed.internal',
      },
      lookupFn: async () => {
        lookupCalls += 1;
        return [{ address: '93.184.216.34', family: 4 }];
      },
    });

    assert.equal(resp.status, 200);
    assert.equal(resp.url, 'https://careers.example.com/feed.json');
    assert.equal(await resp.text(), '{"jobs":[]}');
    assert.equal(lookupCalls, 1, 'DNS lookup must run once and be pinned to socket');
    assert.ok(capturedOpts, 'Expected capturedOpts to be populated');

    const headers = capturedOpts.headers as Record<string, string>;
    assert.equal(capturedOpts.hostname, 'careers.example.com');
    assert.equal(capturedOpts.servername, 'careers.example.com');
    assert.equal(headers['Host'], 'careers.example.com');
    assert.equal(capturedOpts.rejectUnauthorized, true);
    assert.equal(capturedOpts.agent, false);
    assert.equal(headers['Accept'], 'application/json');
    for (const key of Object.keys(headers)) {
      const lower = key.toLowerCase();
      assert.ok(
        !['authorization', 'proxy-authorization', 'cookie', 'cookie2'].includes(lower),
        `Sensitive header ${key} must be stripped`,
      );
    }
  });

  it('supports public literal-IP HTTPS targets without SNI and maintains strict certificate verification', async () => {
    const captured: https.RequestOptions[] = [];
    mock.method(
      https,
      'request',
      createMockRequestStub((opts, cb) => {
        captured.push(opts);
        cb(createMockIncomingResponse(200, {}, ['ok']));
      }),
    );

    const v4Resp = await safeOutboundRequest('https://93.184.216.34/jobs.json');
    assert.equal(v4Resp.status, 200);
    assert.equal(captured[0].hostname, '93.184.216.34');
    assert.equal(captured[0].servername, undefined);
    assert.equal(captured[0].rejectUnauthorized, true);
    assert.equal((captured[0].headers as Record<string, string>)['Host'], '93.184.216.34');

    const v6Resp = await safeOutboundRequest('https://[2606:4700:4700::1111]/jobs.json');
    assert.equal(v6Resp.status, 200);
    assert.equal(captured[1].hostname, '2606:4700:4700::1111');
    assert.equal(captured[1].servername, undefined);
    assert.equal(captured[1].rejectUnauthorized, true);
    assert.equal((captured[1].headers as Record<string, string>)['Host'], '[2606:4700:4700::1111]');
  });

  it('uses pinned HTTP transport on port 80 for http:// URLs', async () => {
    let httpOpts = undefined as http.RequestOptions | undefined;
    mock.method(
      https,
      'request',
      createMockRequestStub(() => {
        throw new Error('https.request must not be called for http:// URLs');
      }),
    );
    mock.method(
      http,
      'request',
      createMockRequestStub((opts, cb) => {
        httpOpts = opts;
        cb(createMockIncomingResponse(200, { 'content-type': 'application/rss+xml' }, ['<rss />']));
      }),
    );

    const resp = await safeOutboundRequest('http://feeds.example.com/jobs.xml', {
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });

    assert.equal(resp.status, 200);
    assert.equal(await resp.text(), '<rss />');
    assert.ok(httpOpts);
    assert.equal(httpOpts.protocol, 'http:');
    assert.equal(httpOpts.port, 80);
    assert.equal(httpOpts.hostname, 'feeds.example.com');
    assert.equal((httpOpts.headers as Record<string, string>)['Host'], 'feeds.example.com');
    assert.equal(httpOpts.agent, false);
    assert.equal((httpOpts as https.RequestOptions).servername, undefined);
  });
});

describe('Redirect Validation, Header Isolation, Timeouts, Limits & Retries', () => {
  it('blocks redirects to loopback, IPv6 ::1, metadata, file://, and missing/empty/malformed Location headers', async () => {
    const blockedLocations: Array<Record<string, string>> = [
      { location: 'http://127.0.0.1/admin' },
      { location: 'http://[::1]/admin' },
      { location: 'http://metadata.google.internal/computeMetadata/v1/' },
      { location: 'http://169.254.169.254/computeMetadata/v1/' },
      { location: 'file:///etc/passwd' },
      {}, // missing Location
      { location: '   ' }, // empty Location
      { location: 'http://[::1' }, // malformed Location
    ];

    for (const headers of blockedLocations) {
      mock.restoreAll();
      let requestCount = 0;
      mock.method(
        https,
        'request',
        createMockRequestStub((_opts, cb) => {
          requestCount += 1;
          cb(createMockIncomingResponse(302, headers, []));
        }),
      );
      mock.method(
        http,
        'request',
        createMockRequestStub(() => {
          throw new Error('Blocked redirect destination must never initiate HTTP connection');
        }),
      );

      await assert.rejects(
        () =>
          fetchWithRetry(
            'https://jobs.example.com/redirect',
            {
              lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
            },
            3,
          ),
        OutboundUrlBlockedError,
        `Expected OutboundUrlBlockedError for redirect headers: ${JSON.stringify(headers)}`,
      );
      assert.equal(requestCount, 1, 'SSRF-blocked redirects must never be retried');
    }
  });

  it('updates Host and TLS SNI on every hop, never forwards sensitive headers, and enforces max 5 redirects', async () => {
    const hopCaptures: https.RequestOptions[] = [];
    mock.method(
      https,
      'request',
      createMockRequestStub((opts, cb) => {
        hopCaptures.push(opts);
        if (opts.hostname === 'jobs.example.com' && opts.path === '/start') {
          cb(createMockIncomingResponse(301, { location: 'https://cdn.example.com/step-2' }, []));
          return;
        }
        if (opts.hostname === 'cdn.example.com' && opts.path === '/step-2') {
          cb(createMockIncomingResponse(302, { location: '/final-job' }, []));
          return;
        }
        cb(createMockIncomingResponse(200, { 'content-type': 'text/html' }, ['<title>UI Designer</title>']));
      }),
    );

    const okResp = await safeOutboundRequest('https://jobs.example.com/start', {
      headers: {
        Accept: 'text/html',
        Authorization: 'Bearer secret-token',
        'Proxy-Authorization': 'Basic proxy-secret',
        Cookie: 'sid=secret',
        Cookie2: '$Version=1; sid=secret',
        Host: 'attacker.example.com',
      },
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });

    assert.equal(hopCaptures.length, 3);
    assert.equal(okResp.url, 'https://cdn.example.com/final-job');
    assert.equal(await okResp.text(), '<title>UI Designer</title>');

    const expectedHosts = ['jobs.example.com', 'cdn.example.com', 'cdn.example.com'];
    hopCaptures.forEach((opts, idx) => {
      const h = opts.headers as Record<string, string>;
      assert.equal(opts.hostname, expectedHosts[idx]);
      assert.equal(opts.servername, expectedHosts[idx]);
      assert.equal(h['Host'], expectedHosts[idx]);
      assert.equal(opts.rejectUnauthorized, true);
      assert.equal(h['Accept'], 'text/html');
      for (const key of Object.keys(h)) {
        const lower = key.toLowerCase();
        assert.ok(
          !['authorization', 'proxy-authorization', 'cookie', 'cookie2'].includes(lower),
          `Hop ${idx} must never forward ${key}`,
        );
      }
    });

    // Exceeding 5 redirects fails cleanly with OutboundUrlBlockedError
    let loopHops = 0;
    mock.restoreAll();
    mock.method(
      https,
      'request',
      createMockRequestStub((_opts, cb) => {
        loopHops += 1;
        cb(createMockIncomingResponse(302, { location: `https://jobs.example.com/hop-${loopHops}` }, []));
      }),
    );

    await assert.rejects(
      () =>
        safeOutboundRequest('https://jobs.example.com/hop-0', {
          lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        }),
      OutboundUrlBlockedError,
    );
    assert.equal(loopHops, 6, 'Initial request + 5 redirects allowed; 6th redirect must block');
  });

  async function flushMicrotasks(rounds = 20): Promise<void> {
    for (let i = 0; i < rounds; i++) {
      await Promise.resolve();
    }
  }

  it('enforces the shared 15-second deadline across redirects and destroys stalled requests', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });

    const createdReqs: MockClientRequest[] = [];
    const hopTimeouts: Array<number | undefined> = [];

    mock.method(
      https,
      'request',
      createMockRequestStub(
        (opts, cb) => {
          hopTimeouts.push(opts.timeout);
          if (opts.path === '/slow-redirect') {
            setTimeout(() => {
              cb(createMockIncomingResponse(302, { location: 'https://cdn.example.com/stalled-hop' }, []));
            }, 9_000);
            return;
          }
          // Hop 2 intentionally never calls cb (stalls until shared 15s deadline expires)
        },
        (req) => {
          createdReqs.push(req);
        },
      ),
    );

    const pending = safeOutboundRequest('https://jobs.example.com/slow-redirect', {
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    const assertion = assert.rejects(pending, /timed out/i);

    await flushMicrotasks();
    mock.timers.tick(9_000);

    await flushMicrotasks();
    mock.timers.tick(6_000);

    await assertion;
    assert.equal(createdReqs.length, 2);
    assert.equal(hopTimeouts[0], DEFAULT_OUTBOUND_TIMEOUT_MS);
    assert.ok((hopTimeouts[1] ?? 0) <= 6_000 && (hopTimeouts[1] ?? 0) > 0);
    assert.equal(createdReqs[1].destroyed, true, 'Stalled redirect hop must be destroyed on deadline expiry');
    assert.match(createdReqs[1].destroyError?.message || '', /timed out/i);
  });

  it('destroys requests when an open response body stalls past the 15-second deadline', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });

    let reqRef: MockClientRequest | undefined;
    mock.method(
      https,
      'request',
      createMockRequestStub(
        (_opts, cb) => {
          // Emit headers and partial chunk, but never emit 'end'
          cb(createMockIncomingResponse(200, { 'content-type': 'text/html' }, ['<html>partial'], { emitEnd: false }));
        },
        (req) => {
          reqRef = req;
        },
      ),
    );

    const pending = safeOutboundRequest('https://jobs.example.com/stalled-body', {
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    const assertion = assert.rejects(pending, /timed out after 15000ms/i);

    await flushMicrotasks();
    mock.timers.tick(DEFAULT_OUTBOUND_TIMEOUT_MS);

    await assertion;
    assert.ok(reqRef);
    assert.equal(reqRef.destroyed, true, 'Request with stalled response body must be destroyed');
    assert.match(reqRef.destroyError?.message || '', /timed out after 15000ms/i);
  });

  it('rejects Content-Length > 5 MB before buffering, rejects multi-chunk > 5 MB, and accepts exactly 5 MB', async () => {
    // 1. Content-Length > 5 MB rejected before buffering and never retried
    let headerAttempts = 0;
    let headerResRef: MockIncomingResponse | undefined;
    let headerReqRef: MockClientRequest | undefined;

    mock.method(
      https,
      'request',
      createMockRequestStub(
        (_opts, cb) => {
          headerAttempts += 1;
          headerResRef = createMockIncomingResponse(
            200,
            { 'content-length': String(DEFAULT_OUTBOUND_MAX_BYTES + 1) },
            [Buffer.alloc(1024, 'a')],
          );
          cb(headerResRef);
        },
        (req) => {
          headerReqRef = req;
        },
      ),
    );

    await assert.rejects(
      () =>
        fetchWithRetry(
          'https://jobs.example.com/too-large-header',
          { lookupFn: async () => [{ address: '93.184.216.34', family: 4 }] },
          3,
        ),
      ResponseTooLargeError,
    );
    assert.equal(headerAttempts, 1);
    assert.equal(headerResRef?.destroyed, true);
    assert.equal(headerReqRef?.destroyed, true);

    // 2. Multiple chunks totaling > 5 MB rejected mid-stream and never retried
    mock.restoreAll();
    let multiAttempts = 0;
    let multiResRef: MockIncomingResponse | undefined;
    let multiReqRef: MockClientRequest | undefined;
    const twoMb = Buffer.alloc(2 * 1024 * 1024, 'b');
    const oneMbPlusOne = Buffer.alloc(1 * 1024 * 1024 + 1, 'c');

    mock.method(
      https,
      'request',
      createMockRequestStub(
        (_opts, cb) => {
          multiAttempts += 1;
          multiResRef = createMockIncomingResponse(200, {}, [twoMb, twoMb, oneMbPlusOne]);
          cb(multiResRef);
        },
        (req) => {
          multiReqRef = req;
        },
      ),
    );

    await assert.rejects(
      () =>
        fetchWithRetry(
          'https://jobs.example.com/too-large-stream',
          { lookupFn: async () => [{ address: '93.184.216.34', family: 4 }] },
          3,
        ),
      ResponseTooLargeError,
    );
    assert.equal(multiAttempts, 1);
    assert.equal(multiResRef?.destroyed, true);
    assert.equal(multiReqRef?.destroyed, true);

    // 3. Exactly 5 MB across multiple chunks succeeds
    mock.restoreAll();
    const oneMbExact = Buffer.alloc(1 * 1024 * 1024, 'd');
    mock.method(
      https,
      'request',
      createMockRequestStub((_opts, cb) => {
        cb(createMockIncomingResponse(200, { 'content-length': String(DEFAULT_OUTBOUND_MAX_BYTES) }, [twoMb, twoMb, oneMbExact]));
      }),
    );

    const okResp = await safeOutboundRequest('https://jobs.example.com/exact-5mb', {
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    assert.equal(okResp.status, 200);
    const text = await okResp.text();
    assert.equal(Buffer.byteLength(text), DEFAULT_OUTBOUND_MAX_BYTES);
  });

  it('retries transient 503 and 429 responses and recovers on a subsequent attempt', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });

    let attempts = 0;
    mock.method(
      https,
      'request',
      createMockRequestStub((_opts, cb) => {
        attempts += 1;
        if (attempts === 1) {
          cb(createMockIncomingResponse(503, {}, ['Service Unavailable']));
          return;
        }
        if (attempts === 2) {
          cb(createMockIncomingResponse(429, {}, ['Too Many Requests']));
          return;
        }
        cb(createMockIncomingResponse(200, { 'content-type': 'application/json' }, ['{"ok":true}']));
      }),
    );

    const pending = fetchWithRetry(
      'https://jobs.example.com/flaky-feed',
      { lookupFn: async () => [{ address: '93.184.216.34', family: 4 }] },
      3,
    );

    // Allow attempt 1 to complete, then tick 800ms backoff before attempt 2
    await flushMicrotasks();
    mock.timers.tick(800);

    // Allow attempt 2 to complete, then tick 1600ms backoff before attempt 3
    await flushMicrotasks();
    mock.timers.tick(1600);

    const resp = await pending;
    assert.equal(attempts, 3);
    assert.equal(resp.ok, true);
    assert.equal(resp.status, 200);
    assert.equal(await resp.text(), '{"ok":true}');
  });
});

describe('URL Normalization & Discovery Source Compatibility', () => {
  it('strips analytics tracking params while preserving ATS parameters such as src and ref', () => {
    assert.equal(
      normalizeJobUrl('https://www.linkedin.com/jobs/view/123456/?utm_source=email&trk=abc&lipi=xyz#top'),
      'https://www.linkedin.com/jobs/view/123456',
    );
    assert.equal(
      normalizeJobUrl('https://boards.greenhouse.io/acme/jobs/123/?src=jobboard&ref=42&utm_campaign=q4&fbclid=fb1#apply'),
      'https://boards.greenhouse.io/acme/jobs/123?src=jobboard&ref=42',
    );
  });

  it('classifies LinkedIn and Naukri using exact hostnames and legitimate subdomains only', () => {
    for (const url of [
      'https://linkedin.com/jobs/view/123',
      'https://www.linkedin.com/jobs/view/123',
      'https://jobs.linkedin.com/jobs/view/123',
    ]) {
      assert.deepEqual(
        classifySourceCategory('External Jobs', url),
        { category: 'LinkedIn', priority: 1 },
      );
    }

    for (const url of [
      'https://naukri.com/job-listings-designer-123',
      'https://www.naukri.com/job-listings-designer-123',
      'https://jobs.naukri.com/job-listings-designer-123',
    ]) {
      assert.deepEqual(
        classifySourceCategory('External Jobs', url),
        { category: 'Naukri', priority: 2 },
      );
    }
  });

  it('does not classify spoofed or misleading hostnames as LinkedIn or Naukri', () => {
    const spoofedUrls = [
      'https://linkedin.com.evil.example/jobs/view/123',
      'https://evil-linkedin.com/jobs/view/123',
      'https://naukri.com.fake.example/job-listings-123',
      'https://evil-naukri.com/job-listings-123',
      'https://careers.example.com/linkedin.com/jobs/view/123',
      'https://careers.example.com/jobs/designer?naukri.com',
    ];

    for (const url of spoofedUrls) {
      assert.deepEqual(
        classifySourceCategory('External Jobs', url),
        { category: 'Manual Entries', priority: 5 },
        `Unexpected platform classification for ${url}`,
      );
    }
  });

  it('detects email alert platforms from sender domains rather than body URL text', () => {
    const body =
      'Senior Graphic Designer\nExample Company\nPune, India\n' +
      'https://careers.example.com/jobs/designer?source=linkedin.com';

    const externalSender = parseEmailAlertContent(
      body,
      'auto',
      { from: 'Jobs <alerts@evil.example>', subject: 'New job opportunity' },
    );

    assert.equal(externalSender.detectedPlatform, 'Company Career Alert');
    assert.equal(externalSender.candidates.length, 1);
    assert.equal(externalSender.candidates[0].sourceName, 'Company Career Alert');

    const linkedinSender = parseEmailAlertContent(
      body,
      'auto',
      { from: 'Jobs <alerts@linkedin.com>', subject: 'New job opportunity' },
    );

    assert.equal(linkedinSender.detectedPlatform, 'LinkedIn Job Alert');
  });

  it('preserves LinkedIn/Naukri skip handling and validates manual URL redirects cleanly', async () => {
    const liResult = await inspectManualJobUrl('https://www.linkedin.com/jobs/view/123456/?utm_source=email&trk=abc#top');
    assert.equal(liResult.canonicalUrl, 'https://www.linkedin.com/jobs/view/123456');
    assert.match(liResult.fetchNotice, /LinkedIn and Naukri/i);

    const naukriResult = await inspectManualJobUrl('https://www.naukri.com/job-listings-graphic-designer-123/?src=alert&utm_source=email');
    assert.equal(naukriResult.canonicalUrl, 'https://www.naukri.com/job-listings-graphic-designer-123?src=alert');
    assert.match(naukriResult.fetchNotice, /LinkedIn and Naukri/i);

    // Spoofed domain containing "linkedin.com" as substring must NOT bypass validation
    await assert.rejects(
      () => inspectManualJobUrl('https://evil-linkedin.com:8443/jobs/view/123'),
      OutboundUrlBlockedError,
    );

    // Public manual URL redirecting to a private IP must propagate OutboundUrlBlockedError
    mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }] as unknown as never);
    mock.method(
      https,
      'request',
      createMockRequestStub((_opts, cb) => {
        cb(createMockIncomingResponse(302, { location: 'http://127.0.0.1/secret' }, []));
      }),
    );
    await assert.rejects(
      () => inspectManualJobUrl('https://careers.example.com/jobs/designer?src=portal'),
      OutboundUrlBlockedError,
    );
  });

  it('preserves compatibility with Remotive feeds, JSON-LD career pages, and email/manual source skips', async () => {
    mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }] as unknown as never);

    // 1. email_alert_webhook and manual_url make zero outbound requests
    mock.method(
      https,
      'request',
      createMockRequestStub(() => {
        throw new Error('Skipped sources must not perform outbound requests');
      }),
    );
    const emailSkip = await fetchFromPermittedSource({
      id: 1,
      name: 'LinkedIn Job Alert Email',
      sourceType: 'email_alert_webhook',
      endpointUrl: '',
      configJson: '{}',
    });
    assert.deepEqual(emailSkip.candidates, []);

    const manualSkip = await fetchFromPermittedSource({
      id: 2,
      name: 'Manual URL',
      sourceType: 'manual_url',
      endpointUrl: '',
      configJson: '{}',
    });
    assert.deepEqual(manualSkip.candidates, []);

    // 2. remotive_api public feed compatibility
    mock.restoreAll();
    mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }] as unknown as never);
    mock.method(
      https,
      'request',
      createMockRequestStub((_opts, cb) => {
        cb(
          createMockIncomingResponse(
            200,
            { 'content-type': 'application/json' },
            [
              JSON.stringify({
                jobs: [
                  {
                    id: 101,
                    title: 'Senior UI/UX Designer',
                    company_name: 'Studio North',
                    url: 'https://remotive.com/remote-jobs/design/senior-ui-ux-101',
                    candidate_required_location: 'India',
                    salary: '$80k',
                    publication_date: '2026-12-01',
                    description: '<p>2-4 years experience in Figma</p>',
                  },
                  {
                    id: 102,
                    title: 'Backend Go Engineer',
                    company_name: 'Cloud Corp',
                    url: 'https://remotive.com/remote-jobs/dev/go-102',
                    candidate_required_location: 'India',
                    description: '<p>Go and Kubernetes</p>',
                  },
                  {
                    id: 103,
                    title: 'Visual Brand Designer',
                    company_name: 'Studio Worldwide',
                    url: 'https://remotive.com/remote-jobs/design/brand-103',
                    candidate_required_location: 'Worldwide',
                    description: '<p>2-4 years experience in Figma across European hours</p>',
                  },
                ],
              }),
            ],
          ),
        );
      }),
    );

    const remotiveRes = await fetchFromPermittedSource({
      id: 3,
      name: 'Remotive Design Jobs',
      sourceType: 'remotive_api',
      endpointUrl: 'https://remotive.com/api/remote-jobs?category=design',
      configJson: '{}',
    });
    assert.equal(remotiveRes.error, undefined);
    assert.equal(remotiveRes.candidates.length, 1);
    assert.equal(remotiveRes.candidates[0].title, 'Senior UI/UX Designer');
    assert.equal(remotiveRes.candidates[0].sourceCategory, 'Public Feeds');

    // 3. career_page_feed JSON-LD extraction after legitimate redirect
    mock.restoreAll();
    mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }] as unknown as never);
    mock.method(
      https,
      'request',
      createMockRequestStub((opts, cb) => {
        if (opts.hostname === 'careers.example.com') {
          cb(createMockIncomingResponse(302, { location: 'https://boards.greenhouse.io/example/jobs/555?src=careers' }, []));
          return;
        }
        cb(
          createMockIncomingResponse(
            200,
            { 'content-type': 'text/html' },
            [
              `<script type="application/ld+json">${JSON.stringify({
                '@context': 'https://schema.org',
                '@type': 'JobPosting',
                title: 'Presentation Designer',
                hiringOrganization: { name: 'Example Studio' },
                description: '<p>3+ years PowerPoint and deck design</p>',
                jobLocation: { address: { addressLocality: 'Bengaluru', addressCountry: 'India' } },
              })}</script>`,
            ],
          ),
        );
      }),
    );

    const careerRes = await fetchFromPermittedSource({
      id: 4,
      name: 'Example Careers',
      sourceType: 'career_page_feed',
      endpointUrl: 'https://careers.example.com/design-role',
      configJson: '{}',
    });
    assert.equal(careerRes.error, undefined);
    assert.equal(careerRes.candidates.length, 1);
    assert.equal(careerRes.candidates[0].title, 'Presentation Designer');
    assert.equal(careerRes.candidates[0].jobUrl, 'https://boards.greenhouse.io/example/jobs/555?src=careers');
    assert.equal(careerRes.candidates[0].location, 'Bengaluru, India');
  });
});

describe('HTML entity decoding', () => {
  it('decodes supported HTML entities exactly once', () => {
    assert.equal(stripHtmlToText('&amp;'), '&');
    assert.equal(stripHtmlToText('&lt;'), '<');
    assert.equal(stripHtmlToText('&gt;'), '>');
    assert.equal(stripHtmlToText('&quot;'), '"');
    assert.equal(stripHtmlToText('&#39;'), "'");
    assert.equal(stripHtmlToText('&nbsp;'), '');
  });

  it('does not decode nested entities more than once', () => {
    assert.equal(stripHtmlToText('&amp;lt;'), '&lt;');
    assert.equal(stripHtmlToText('&amp;gt;'), '&gt;');
    assert.equal(stripHtmlToText('&amp;amp;'), '&amp;');
  });

  it('continues stripping HTML tags and decoding ordinary text', () => {
    assert.equal(
      stripHtmlToText('<p>Design &amp; Branding</p>'),
      'Design & Branding',
    );
  });
});


describe('HTML parser sanitization', () => {
  it('removes script content with malformed closing tags', () => {
    assert.equal(
      stripHtmlToText('<script>alert(1)</script >Safe text'),
      'Safe text',
    );

    assert.equal(
      stripHtmlToText('<script>alert(1)</script foo="bar">Safe text'),
      'Safe text',
    );
  });

  it('removes style content and preserves ordinary text', () => {
    assert.equal(
      stripHtmlToText('<style>body { display: none; }</style><p>Visible text</p>'),
      'Visible text',
    );
  });

  it('handles uppercase tags and malformed HTML comments', () => {
    assert.equal(
      stripHtmlToText('<SCRIPT>alert(1)</SCRIPT><P>Safe text</P>'),
      'Safe text',
    );

    assert.equal(
      stripHtmlToText('<!-- hidden content --!><p>Visible text</p>'),
      'Visible text',
    );
  });

  it('preserves nested text and decodes entities once', () => {
    assert.equal(
      stripHtmlToText('<div><p>Design <strong>&amp; Branding</strong></p></div>'),
      'Design & Branding',
    );

    assert.equal(
      stripHtmlToText('<p>&amp;lt;</p>'),
      '&lt;',
    );
  });
});
