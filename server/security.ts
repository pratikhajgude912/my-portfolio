import crypto from 'node:crypto';
import dns from 'node:dns/promises';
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
  'lipi',
  'ref',
  'src',
  'fbclid',
  'gclid',
]);

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local / cloud metadata 169.254.169.254
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast/reserved
  return false;
}

function isPrivateOrReservedIp(ip: string): boolean {
  const clean = ip.toLowerCase().split('%')[0];
  if (net.isIPv4(clean)) return isPrivateOrReservedIpv4(clean);
  if (net.isIPv6(clean)) {
    if (clean === '::1' || clean === '::' || clean.startsWith('fe80:') || clean.startsWith('fc') || clean.startsWith('fd')) {
      return true;
    }
    if (clean.startsWith('::ffff:')) {
      const mapped = clean.slice('::ffff:'.length);
      return isPrivateOrReservedIpv4(mapped);
    }
    return false;
  }
  return true;
}

export async function validateOutboundUrl(rawUrl: string): Promise<URL> {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed || trimmed.length > 2048) {
    throw new Error('Please provide a valid URL under 2048 characters.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid URL format.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are permitted.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are not permitted.');
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Local or internal hostnames are not permitted.');
  }
  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error('Private, loopback, or metadata IP addresses are not permitted.');
    }
    return parsed;
  }
  try {
    const records = await dns.lookup(host, { all: true });
    if (!records.length) {
      throw new Error('Could not resolve host.');
    }
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        throw new Error('Resolved destination points to a restricted network address.');
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('restricted')) throw err;
    throw new Error(`Host lookup failed for ${host}.`);
  }
  return parsed;
}

export function normalizeJobUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl.trim());
    u.hash = '';
    const kept = new URLSearchParams();
    for (const [k, v] of u.searchParams.entries()) {
      if (!TRACKING_PARAMS.has(k.toLowerCase())) {
        kept.append(k, v);
      }
    }
    const qs = kept.toString();
    u.search = qs ? `?${qs}` : '';
    let pathName = u.pathname.replace(/\/+$/, '');
    if (!pathName) pathName = '/';
    u.pathname = pathName;
    u.hostname = u.hostname.toLowerCase();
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
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>|<\/li>|<\/div>|<\/h[1-6]>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
