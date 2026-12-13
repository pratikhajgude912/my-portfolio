import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import crypto from 'node:crypto';
import type { LookupAddress } from 'node:dns';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

const TRACKING_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'refid',
  'trackingid',
  'trk',
  'trkemail',
  'lipi',
  'midtoken',
  'midsig',
  'otptoken',
  'eid',
  'originalsubdomain',
  'fbclid',
  'gclid',
]);

export const DEFAULT_OUTBOUND_TIMEOUT_MS = 15_000;
export const DEFAULT_OUTBOUND_MAX_REDIRECTS = 5;
export const DEFAULT_OUTBOUND_MAX_BYTES = 5 * 1024 * 1024; // 5 MB

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

const BLOCKED_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.arpa',
  '.localdomain',
  '.home',
  '.lan',
  '.corp',
  '.intranet',
];

export class OutboundUrlBlockedError extends Error {
  readonly code = 'SSRF_BLOCKED';
  constructor(message: string) {
    super(message);
    this.name = 'OutboundUrlBlockedError';
  }
}

export class ResponseTooLargeError extends Error {
  readonly code = 'RESPONSE_TOO_LARGE';
  constructor(message: string) {
    super(message);
    this.name = 'ResponseTooLargeError';
  }
}

export type LookupAllFn = (hostname: string) => Promise<LookupAddress[]>;

export interface ValidatedOutboundTarget {
  url: URL;
  host: string;
  port: number;
  isLiteralIp: boolean;
  addresses: LookupAddress[];
}

export interface SafeOutboundRequestOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxRedirects?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  lookupFn?: LookupAllFn;
}

export interface SafeOutboundResponse {
  ok: boolean;
  status: number;
  url: string;
  headers: {
    get(name: string): string | null;
  };
  text(): Promise<string>;
}

export function normalizeHostname(rawHostname: string): string {
  const lowered = rawHostname.trim().toLowerCase();

  let end = lowered.length;
  while (end > 0 && lowered[end - 1] === '.') {
    end--;
  }

  const normalized = lowered.slice(0, end);

  if (normalized.startsWith('[') && normalized.endsWith(']')) {
    return normalized.slice(1, -1);
  }

  return normalized;
}

export function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8 ("this" network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 (6to4 relay)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved/broadcast)
  return false;
}

function parseIpv6Groups(ip: string): number[] | null {
  const clean = ip.toLowerCase().split('%')[0];
  if (!net.isIPv6(clean)) return null;

  let working = clean;
  // Convert trailing embedded dotted-quad IPv4 (e.g. ::ffff:127.0.0.1) to two 16-bit hex groups
  const lastColon = working.lastIndexOf(':');
  const tail = lastColon >= 0 ? working.slice(lastColon + 1) : '';
  if (tail.includes('.')) {
    if (!net.isIPv4(tail)) return null;
    const v4 = tail.split('.').map(Number);
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const nums: number[] = [];
    for (const t of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(t)) return null;
      nums.push(Number.parseInt(t, 16));
    }
    return nums;
  };

  if (halves.length === 1) {
    const groups = parsePart(halves[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parsePart(halves[0]);
  const right = parsePart(halves[1]);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function twoGroupsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const clean = normalizeHostname(ip).split('%')[0];
  if (net.isIPv4(clean)) return isPrivateOrReservedIpv4(clean);
  if (net.isIPv6(clean)) {
    const g = parseIpv6Groups(clean);
    if (!g) return true;
    const [g0, g1, g2, g3, g4, g5, g6, g7] = g;

    // ::/96 (covers ::/128 unspecified, ::1/128 loopback, and deprecated IPv4-compatible addresses)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return true;
    }
    // ::ffff:0:0/96 (IPv4-mapped IPv6)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
      return isPrivateOrReservedIpv4(twoGroupsToIpv4(g6, g7));
    }
    // ::ffff:0:0:0/96 (IPv4-translated SIIT)
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
      return isPrivateOrReservedIpv4(twoGroupsToIpv4(g6, g7));
    }
    // 64:ff9b::/96 (NAT64 well-known prefix)
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return isPrivateOrReservedIpv4(twoGroupsToIpv4(g6, g7));
    }
    // 64:ff9b:1::/48 (NAT64 local-use)
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) {
      return true;
    }
    // 100::/64 (discard-only)
    if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) {
      return true;
    }
    // 2001::/32 (Teredo) and 2001:2::/48 (benchmarking) and 2001:db8::/32 (documentation)
    if (g0 === 0x2001 && (g1 === 0 || (g1 === 0x0002 && g2 === 0) || g1 === 0x0db8)) {
      return true;
    }
    // 2002::/16 (6to4)
    if (g0 === 0x2002) {
      return true;
    }
    // fc00::/7 (Unique Local Addresses - includes fd00:ec2::254 cloud metadata)
    if ((g0 & 0xfe00) === 0xfc00) {
      return true;
    }
    // fe80::/10 (link-local) and fec0::/10 (deprecated site-local)
    if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) {
      return true;
    }
    // ff00::/8 (multicast)
    if ((g0 & 0xff00) === 0xff00) {
      return true;
    }
    return false;
  }
  return true;
}

const defaultLookupAll: LookupAllFn = async (hostname: string) =>
  dns.lookup(hostname, { all: true, verbatim: true });

export async function validateAndResolveOutboundUrl(
  rawUrl: string,
  lookupFn: LookupAllFn = defaultLookupAll,
): Promise<ValidatedOutboundTarget> {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed || trimmed.length > 2048) {
    throw new OutboundUrlBlockedError('Please provide a valid URL under 2048 characters.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new OutboundUrlBlockedError('Invalid URL format.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new OutboundUrlBlockedError('Only http:// and https:// URLs are permitted.');
  }
  if (parsed.username || parsed.password) {
    throw new OutboundUrlBlockedError('URLs with embedded credentials are not permitted.');
  }

  const expectedDefaultPort = parsed.protocol === 'https:' ? 443 : 80;
  if (parsed.port) {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum !== expectedDefaultPort) {
      throw new OutboundUrlBlockedError(
        `Non-standard port (${parsed.port}) is not permitted. Only standard HTTP (80) and HTTPS (443) ports are allowed.`,
      );
    }
  }

  if (parsed.hostname.includes('..')) {
    throw new OutboundUrlBlockedError('Invalid hostname format.');
  }
  const host = normalizeHostname(parsed.hostname);
  if (!host) {
    throw new OutboundUrlBlockedError('Hostname is required.');
  }
  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw new OutboundUrlBlockedError('Local or internal hostnames are not permitted.');
  }

  const ipFamily = net.isIP(host);
  if (ipFamily !== 6) {
    parsed.hostname = host;
  }
  if (ipFamily !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw new OutboundUrlBlockedError('Private, loopback, or metadata IP addresses are not permitted.');
    }
    return {
      url: parsed,
      host,
      port: expectedDefaultPort,
      isLiteralIp: true,
      addresses: [{ address: host, family: ipFamily === 6 ? 6 : 4 }],
    };
  }

  // Reject single-label hostnames (e.g. internal service names like "postgres" or "metadata")
  if (!host.includes('.')) {
    throw new OutboundUrlBlockedError('Single-label internal hostnames are not permitted.');
  }

  let records: LookupAddress[];
  try {
    records = await lookupFn(host);
  } catch {
    throw new OutboundUrlBlockedError(`Host lookup failed for ${host}.`);
  }

  if (!records || records.length === 0) {
    throw new OutboundUrlBlockedError(`Could not resolve host ${host}.`);
  }

  const validatedAddresses: LookupAddress[] = [];
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new OutboundUrlBlockedError('Resolved destination points to a restricted network address.');
    }
    validatedAddresses.push({
      address: rec.address,
      family: rec.family === 6 ? 6 : 4,
    });
  }

  return {
    url: parsed,
    host,
    port: expectedDefaultPort,
    isLiteralIp: false,
    addresses: validatedAddresses,
  };
}

export async function validateOutboundUrl(
  rawUrl: string,
  lookupFn: LookupAllFn = defaultLookupAll,
): Promise<URL> {
  const validated = await validateAndResolveOutboundUrl(rawUrl, lookupFn);
  return validated.url;
}

export function buildPinnedLookup(
  expectedHost: string,
  pinnedAddresses: LookupAddress[],
): net.LookupFunction {
  return (hostname, options, callback) => {
    const normalized = normalizeHostname(hostname);
    if (normalized !== expectedHost) {
      callback(new OutboundUrlBlockedError(`Unexpected DNS lookup host mismatch (${normalized}).`), '', 4);
      return;
    }
    for (const entry of pinnedAddresses) {
      if (isPrivateOrReservedIp(entry.address)) {
        callback(new OutboundUrlBlockedError('Pinned address failed network safety validation.'), '', 4);
        return;
      }
    }
    if (options && typeof options === 'object' && options.all) {
      callback(null, pinnedAddresses);
      return;
    }
    const desiredFamily = typeof options === 'number' ? options : options?.family;
    const match =
      desiredFamily === 4 || desiredFamily === 6
        ? pinnedAddresses.find((a) => a.family === desiredFamily) || pinnedAddresses[0]
        : pinnedAddresses[0];
    callback(null, match.address, match.family);
  };
}

const STRIPPED_OUTBOUND_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'cookie2',
  'host',
]);

function sanitizeOutboundHeaders(headers?: Record<string, string>): Record<string, string> {
  const clean: Record<string, string> = {};
  if (!headers) return clean;
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.trim().toLowerCase();
    if (STRIPPED_OUTBOUND_HEADERS.has(lower)) continue;
    clean[k] = v;
  }
  return clean;
}

function singlePinnedHttpRequest(
  target: ValidatedOutboundTarget,
  options: {
    headers: Record<string, string>;
    timeoutMs: number;
    maxBytes: number;
    signal?: AbortSignal;
  },
): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  bodyText: string;
}> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error('Request aborted.'));
      return;
    }

    const isHttps = target.url.protocol === 'https:';
    const pinnedLookup = buildPinnedLookup(target.host, target.addresses);
    const requestPath = `${target.url.pathname || '/'}${target.url.search || ''}`;

    const requestOptions: https.RequestOptions = {
      protocol: target.url.protocol,
      hostname: target.host,
      port: target.port,
      path: requestPath,
      method: 'GET',
      headers: {
        ...options.headers,
        Host: target.isLiteralIp ? target.url.host : target.host,
      },
      agent: false,
      lookup: pinnedLookup,
      timeout: options.timeoutMs,
      ...(isHttps
        ? {
            servername: target.isLiteralIp ? undefined : target.host,
            rejectUnauthorized: true,
          }
        : {}),
    };

    let settled = false;
    let overallTimer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      if (overallTimer) {
        clearTimeout(overallTimer);
        overallTimer = null;
      }
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
    };
    const finishError = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const transport = isHttps ? https : http;
    const req = transport.request(requestOptions, (res) => {
      const status = res.statusCode || 0;
      const headers = res.headers;

      if ([301, 302, 303, 307, 308].includes(status)) {
        res.resume();
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ status, headers, bodyText: '' });
        return;
      }

      const declaredLen = Number(headers['content-length']);
      if (Number.isFinite(declaredLen) && declaredLen > options.maxBytes) {
        res.destroy();
        req.destroy();
        finishError(new ResponseTooLargeError(`Response exceeded maximum allowed size of ${options.maxBytes} bytes.`));
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;

      res.on('data', (chunk: Buffer | string) => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        totalBytes += buf.length;
        if (totalBytes > options.maxBytes) {
          res.destroy();
          req.destroy();
          finishError(new ResponseTooLargeError(`Response exceeded maximum allowed size of ${options.maxBytes} bytes.`));
          return;
        }
        chunks.push(buf);
      });

      res.on('end', () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({
          status,
          headers,
          bodyText: Buffer.concat(chunks).toString('utf8'),
        });
      });

      res.on('error', finishError);
    });

    const onAbort = () => {
      req.destroy(new Error('Outbound request aborted due to timeout or cancellation.'));
    };
    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }
    overallTimer = setTimeout(() => {
      req.destroy(new Error(`Outbound request timed out after ${options.timeoutMs}ms.`));
    }, options.timeoutMs);

    req.on('timeout', () => {
      req.destroy(new Error(`Outbound request timed out after ${options.timeoutMs}ms.`));
    });
    req.on('error', finishError);
    req.end();
  });
}

export async function safeOutboundRequest(
  rawUrl: string,
  options: SafeOutboundRequestOptions = {},
): Promise<SafeOutboundResponse> {
  const timeoutMs = Math.max(1000, Math.min(30_000, options.timeoutMs ?? DEFAULT_OUTBOUND_TIMEOUT_MS));
  const maxRedirects = Math.max(0, Math.min(10, options.maxRedirects ?? DEFAULT_OUTBOUND_MAX_REDIRECTS));
  const maxBytes = Math.max(1024, Math.min(20 * 1024 * 1024, options.maxBytes ?? DEFAULT_OUTBOUND_MAX_BYTES));
  const lookupFn = options.lookupFn ?? defaultLookupAll;
  const cleanHeaders = sanitizeOutboundHeaders(options.headers);
  const deadlineAt = Date.now() + timeoutMs;

  let currentUrl = rawUrl;
  for (let hop = 0; ; hop++) {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      throw new Error(`Outbound request timed out after ${timeoutMs}ms.`);
    }

    const validatedTarget = await validateAndResolveOutboundUrl(currentUrl, lookupFn);
    const hopResp = await singlePinnedHttpRequest(validatedTarget, {
      headers: cleanHeaders,
      timeoutMs: remainingMs,
      maxBytes,
      signal: options.signal,
    });

    const isRedirect = [301, 302, 303, 307, 308].includes(hopResp.status);
    if (isRedirect) {
      const rawLoc = hopResp.headers['location'];
      const locValue = Array.isArray(rawLoc) ? rawLoc[0] : rawLoc;
      if (!locValue || !locValue.trim()) {
        throw new OutboundUrlBlockedError(`Redirect response (${hopResp.status}) lacked a valid Location header.`);
      }
      if (hop >= maxRedirects) {
        throw new OutboundUrlBlockedError(`Exceeded maximum redirect limit (${maxRedirects}).`);
      }
      let nextResolved: URL;
      try {
        nextResolved = new URL(locValue.trim(), validatedTarget.url);
      } catch {
        throw new OutboundUrlBlockedError('Malformed redirect destination URL.');
      }
      currentUrl = nextResolved.toString();
      continue;
    }

    const headerMap = new Map<string, string>();
    for (const [key, val] of Object.entries(hopResp.headers)) {
      if (val !== undefined) {
        headerMap.set(key.toLowerCase(), Array.isArray(val) ? val.join(', ') : val);
      }
    }

    return {
      ok: hopResp.status >= 200 && hopResp.status < 300,
      status: hopResp.status,
      url: validatedTarget.url.toString(),
      headers: {
        get(name: string): string | null {
          return headerMap.get(name.toLowerCase()) ?? null;
        },
      },
      async text(): Promise<string> {
        return hopResp.bodyText;
      },
    };
  }
}

export function normalizeJobUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl.trim());
    u.hash = '';
    let pathName = u.pathname.replace(/\/+$/, '');
    if (!pathName) pathName = '/';
    const host = normalizeHostname(u.hostname);

    const isLinkedIn = host === 'linkedin.com' || host.endsWith('.linkedin.com');
    if (isLinkedIn) {
      const currentJobId = (u.searchParams.get('currentJobId') || '').trim();
      const viewMatch = pathName.match(/^\/(?:comm\/)?jobs\/view\/(?:[^/?#]*-)?(\d+)(?:\/.*)?$/i);
      const collectionMatch = /^\/(?:comm\/)?jobs\/collections(?:\/|$)/i.test(pathName);

      if (viewMatch) {
        return `https://www.linkedin.com/jobs/view/${viewMatch[1]}`;
      }
      if (collectionMatch && /^\d+$/.test(currentJobId)) {
        return `https://www.linkedin.com/jobs/view/${currentJobId}`;
      }
      if (/^\/comm\/jobs\/view(?:\/|$)/i.test(pathName)) {
        pathName = pathName.replace(/^\/comm\/jobs\/view/i, '/jobs/view');
      }
      if (host === 'linkedin.com' || /^[a-z]{2}\.linkedin\.com$/i.test(host)) {
        u.hostname = 'www.linkedin.com';
      } else {
        u.hostname = host;
      }
      u.protocol = 'https:';
    } else {
      u.hostname = u.hostname.toLowerCase();
    }

    const kept = new URLSearchParams();
    for (const [k, v] of u.searchParams.entries()) {
      if (!TRACKING_PARAMS.has(k.toLowerCase())) {
        kept.append(k, v);
      }
    }
    const qs = kept.toString();
    u.search = qs ? `?${qs}` : '';
    u.pathname = pathName;
    return u.toString();
  } catch {
    return rawUrl.trim();
  }
}

export function buildDedupeKey(companyName: string, title: string, jobUrl: string): string {
  const normUrl = normalizeJobUrl(jobUrl);
  const normCompany = companyName.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const normTitle = title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  // Primary identity uses normalized company+title if both exist, else canonical URL
  const basis = normCompany && normTitle ? `${normCompany}::${normTitle}` : normUrl;
  return crypto.createHash('sha256').update(basis).digest('hex');
}

export function isJobExpired(expiresAtRaw: string, descriptionText: string): boolean {
  if (expiresAtRaw) {
    const ts = Date.parse(expiresAtRaw);
    if (!Number.isNaN(ts) && ts < Date.now()) {
      return true;
    }
  }
  const lower = (descriptionText || '').toLowerCase();
  if (
    /\bno longer accepting applications\b/.test(lower) ||
    /\bthis job has expired\b/.test(lower) ||
    /\bposition has been filled\b/.test(lower)
  ) {
    return true;
  }
  return false;
}


export function stripHtmlToText(html: string): string {
  const fragment = parseFragment(String(html || ''));
  const output: string[] = [];

  const blockElements = new Set([
    'address', 'article', 'blockquote', 'div', 'dl',
    'fieldset', 'footer', 'form', 'h1', 'h2', 'h3',
    'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main',
    'nav', 'ol', 'p', 'pre', 'section', 'table',
    'tr', 'ul',
  ]);

  function visit(node: DefaultTreeAdapterTypes.ChildNode): void {
        if ('value' in node) {
      output.push(node.value);
      return;
    }

    if (!('tagName' in node)) {
      return;
    }

    const tagName = node.tagName;

    if (
      tagName === 'script' ||
      tagName === 'style' ||
      tagName === 'template'
    ) {
      return;
    }

    if (tagName === 'br') {
      output.push('\n');
      return;
    }

    const isBlock = blockElements.has(tagName);

    if (isBlock) {
      output.push('\n');
    }

    for (const child of node.childNodes) {
      visit(child);
    }

    if (isBlock) {
      output.push('\n');
    }
  }

  for (const child of fragment.childNodes) {
    visit(child);
  }

  return output.join('')
    .replace(/[ \t\f]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
