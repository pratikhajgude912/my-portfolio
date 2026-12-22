import crypto from 'node:crypto';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { and, desc, eq, gte, lt, lte, ne, sql } from 'drizzle-orm';
import { db } from '../src/db/index.ts';
import { analyticsEvents, analyticsSessions, httpTelemetryLogs } from '../src/db/schema.ts';
import { requireOwnerFirebaseAuth } from '../src/middleware/auth.ts';
import { analyticsIngestRateLimiter, ownerRateLimiter } from './rate-limit.ts';

const EPHEMERAL_SALT = crypto.randomBytes(32).toString('hex');
function getSalt(): string {
  const configured = process.env['ANALYTICS_SALT'];
  return configured && configured.trim().length >= 8 ? configured.trim() : EPHEMERAL_SALT;
}

const REGION_NAMES = (() => {
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' });
  } catch {
    return null;
  }
})();

const BOT_RE =
  /bot|crawler|spider|slurp|lighthouse|headlesschrome|curl\/|wget\/|googlehc|uptime|kube-probe|monitor|pingdom|gtmetrix|ahrefs|semrush|bytespider|gptbot|claudebot/i;

const ALLOWED_EVENT_TYPES = new Set([
  'page_view',
  'project_view',
  'cta_click',
  'form_submit',
  'resume_open',
  'resume_download',
  'heartbeat',
]);

const ALLOWED_PAGE_LABELS: Record<string, string> = {
  home: 'Home',
  about: 'About',
  services: 'Services',
  recent: 'Recent Work',
  experience: 'Experience',
  contact: 'Contact',
  work: 'Work Gallery',
  resume: 'Resume Modal',
  hire: 'Hire Me Form',
  'case-study:deck': 'ICR Strategic Communications',
  'case-study:ngo': 'Animal NGO Structure',
  'case-study:olymp': 'Olympic Athletes Social Media',
  'case-study:trend': 'Trendcast Platform UI/UX',
  'case-study:trio': 'TrioXeon Logistics UI/UX',
  'case-study:tarribaj': 'Tarri Baj Branding',
  'case-study:aakar': 'Aakar Logo & Brand Identity',
  'case-study:fresh': 'Fresh Farm UI/UX',
  'case-study:persistent': 'Persistent Systems – Annual Report 2026',
};

const SENSITIVE_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'id_token',
  'code',
  'auth',
  'authorization',
  'key',
  'api_key',
  'apikey',
  'secret',
  'password',
  'pwd',
  'email',
  'phone',
  'tel',
  'state',
  'session',
  'sid',
  'sig',
  'signature',
]);

function cleanText(val: unknown, maxLen: number): string {
  if (typeof val !== 'string') return '';
  return val
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function getHeaderString(req: Request, name: string): string {
  const raw = req.headers[name.toLowerCase()];
  if (Array.isArray(raw)) return cleanText(raw[0] || '', 120);
  return cleanText(raw || '', 120);
}

function decodeGeoValue(val: string): string {
  if (!val) return '';
  try {
    return cleanText(decodeURIComponent(val.replace(/\+/g, ' ')), 100);
  } catch {
    return cleanText(val, 100);
  }
}

export interface GeoInfo {
  countryCode: string;
  countryName: string;
  regionName: string;
  cityName: string;
  geoSource: string;
}

export function extractVerifiedGeoFromHeaders(req: Request): GeoInfo {
  const candidates: Array<{
    source: string;
    country: string;
    region: string;
    city: string;
  }> = [
    {
      source: 'header:cf-ipcountry',
      country: getHeaderString(req, 'cf-ipcountry'),
      region: getHeaderString(req, 'cf-region'),
      city: getHeaderString(req, 'cf-ipcity'),
    },
    {
      source: 'header:x-appengine-country',
      country: getHeaderString(req, 'x-appengine-country'),
      region: getHeaderString(req, 'x-appengine-region'),
      city: getHeaderString(req, 'x-appengine-city'),
    },
    {
      source: 'header:x-vercel-ip-country',
      country: getHeaderString(req, 'x-vercel-ip-country'),
      region: getHeaderString(req, 'x-vercel-ip-country-region'),
      city: getHeaderString(req, 'x-vercel-ip-city'),
    },
    {
      source: 'header:x-geo-country',
      country: getHeaderString(req, 'x-geo-country'),
      region: getHeaderString(req, 'x-geo-region'),
      city: getHeaderString(req, 'x-geo-city'),
    },
    {
      source: 'header:x-country-code',
      country: getHeaderString(req, 'x-country-code'),
      region: getHeaderString(req, 'x-region'),
      city: getHeaderString(req, 'x-city'),
    },
  ];

  for (const c of candidates) {
    const code = c.country.toUpperCase();
    if (/^[A-Z]{2}$/.test(code) && code !== 'XX' && code !== 'ZZ' && code !== 'T1') {
      const countryName = REGION_NAMES?.of(code) || code;
      return {
        countryCode: code,
        countryName: cleanText(countryName, 80),
        regionName: decodeGeoValue(c.region),
        cityName: decodeGeoValue(c.city),
        geoSource: c.source,
      };
    }
  }

  return {
    countryCode: '',
    countryName: '',
    regionName: '',
    cityName: '',
    geoSource: 'unavailable',
  };
}

export function classifyReferrer(
  rawReferrer: string,
  currentHost: string,
): { source: string; host: string; url: string } {
  const trimmed = cleanText(rawReferrer, 500);
  if (!trimmed) return { source: 'Direct', host: '', url: '' };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { source: 'Direct', host: '', url: '' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { source: 'Direct', host: '', url: '' };
  }

  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const ownHost = (currentHost || '').split(':')[0].toLowerCase().replace(/^www\./, '');
  if (!host || (ownHost && host === ownHost)) {
    return { source: 'Direct', host: '', url: '' };
  }

  // Strip fragments and any potentially sensitive query parameters
  parsed.hash = '';
  for (const key of Array.from(parsed.searchParams.keys())) {
    if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
      parsed.searchParams.delete(key);
    }
  }
  const safeUrl = parsed.toString().slice(0, 320);

  let source = 'Other Referrals';
  if (host === 'google.com' || /^google\.[a-z.]+$/.test(host) || host.endsWith('.google.com')) {
    source = 'Google';
  } else if (host === 'linkedin.com' || host.endsWith('.linkedin.com') || host === 'lnkd.in') {
    source = 'LinkedIn';
  } else if (host === 'behance.net' || host.endsWith('.behance.net')) {
    source = 'Behance';
  } else if (host === 'instagram.com' || host.endsWith('.instagram.com')) {
    source = 'Instagram';
  } else if (host === 'bing.com' || host.endsWith('.bing.com')) {
    source = 'Bing';
  } else if (host === 'facebook.com' || host.endsWith('.facebook.com') || host === 'fb.com') {
    source = 'Facebook';
  } else if (host === 'x.com' || host === 'twitter.com' || host === 't.co') {
    source = 'X / Twitter';
  } else if (host === 'dribbble.com' || host.endsWith('.dribbble.com')) {
    source = 'Dribbble';
  } else if (host === 'github.com' || host.endsWith('.github.com')) {
    source = 'GitHub';
  }

  return { source, host, url: safeUrl };
}

export function parseUserAgent(ua: string): { deviceType: string; browserName: string; isBot: boolean } {
  const s = ua || '';
  if (BOT_RE.test(s)) {
    return { deviceType: 'Bot', browserName: 'Crawler', isBot: true };
  }
  let deviceType = 'Desktop';
  if (/ipad|tablet|playbook|silk|(android(?!.*mobi))/i.test(s)) {
    deviceType = 'Tablet';
  } else if (/mobile|iphone|ipod|android.*mobi|blackberry|iemobile|opera mini/i.test(s)) {
    deviceType = 'Mobile';
  }

  let browserName = 'Other';
  if (/edg\//i.test(s)) browserName = 'Edge';
  else if (/opr\/|opera/i.test(s)) browserName = 'Opera';
  else if (/chrome|crios/i.test(s) && !/edg\//i.test(s)) browserName = 'Chrome';
  else if (/firefox|fxios/i.test(s)) browserName = 'Firefox';
  else if (/safari/i.test(s) && !/chrome|crios|android/i.test(s)) browserName = 'Safari';

  return { deviceType, browserName, isBot: false };
}

function hashVisitorId(rawClientVid: string, req: Request, ua: string): string {
  const salt = getSalt();
  const cleanVid = cleanText(rawClientVid, 80);
  if (/^[a-zA-Z0-9_-]{12,64}$/.test(cleanVid)) {
    return crypto.createHash('sha256').update(`${salt}:vid:${cleanVid}`).digest('hex').slice(0, 32);
  }
  // Fallback when storage is blocked: daily rotating salted hash (never stores raw IP)
  const day = new Date().toISOString().slice(0, 10);
  const ip = cleanText(req.ip || req.socket.remoteAddress || 'unknown', 64);
  return crypto.createHash('sha256').update(`${salt}:day:${day}:${ip}:${ua.slice(0, 120)}`).digest('hex').slice(0, 32);
}

function sanitizePathForTelemetry(rawUrl: string): string {
  const pathname = (rawUrl || '/').split('?')[0].split('#')[0] || '/';
  return cleanText(pathname, 200) || '/';
}

function shouldSkipTelemetry(pathname: string, statusCode: number): boolean {
  // Always capture HTTP errors (4xx/5xx) including broken assets/404s
  if (statusCode >= 400) return false;
  // Skip Vite dev internal noise and analytics self-pings on success
  if (
    pathname.startsWith('/@') ||
    pathname.startsWith('/__vite') ||
    pathname.startsWith('/node_modules/') ||
    pathname.startsWith('/api/analytics/collect') ||
    pathname.startsWith('/api/analytics/dashboard') ||
    pathname === '/favicon.ico'
  ) {
    return true;
  }
  // Skip large static media/font assets on success so telemetry stays focused on pages & APIs
  if (/\.(webp|png|jpg|jpeg|gif|svg|ico|woff2?|otf|ttf|mp4|webm|css|js|map|pdf)$/i.test(pathname)) {
    return true;
  }
  return false;
}

export function createTelemetryMiddleware() {
  return (req: Request, res: Response, next: NextFunction) => {
    const startNs = process.hrtime.bigint();
    res.on('finish', () => {
      const statusCode = res.statusCode || 200;
      const pathname = sanitizePathForTelemetry(req.originalUrl || req.url || '/');
      if (shouldSkipTelemetry(pathname, statusCode)) return;

      const durationMs = Math.max(0, Math.round(Number(process.hrtime.bigint() - startNs) / 1_000_000));
      const method = cleanText(req.method || 'GET', 10).toUpperCase();
      const isApi = pathname.startsWith('/api/');
      const isAsset = /\.(webp|png|jpg|jpeg|gif|svg|ico|woff2?|otf|ttf|mp4|webm|css|js|map|pdf)$/i.test(pathname);
      let category = isApi ? 'api' : isAsset ? 'asset' : 'page';
      let errorKind = '';
      if (statusCode >= 400) {
        category = isApi ? 'api_error' : 'error';
        if (statusCode === 404) errorKind = '404';
        else if (statusCode === 500) errorKind = '500';
        else if (statusCode === 504) errorKind = '504';
        else if (statusCode >= 500) errorKind = '5xx';
        else errorKind = '4xx';
      }

      // Non-blocking fire-and-forget insert so tracking never slows response delivery
      db.insert(httpTelemetryLogs)
        .values({
          method,
          path: pathname,
          statusCode,
          durationMs,
          category,
          errorKind,
        })
        .catch(() => {
          // Intentionally swallow telemetry write errors so user requests never fail
        });
    });
    next();
  };
}

function normalizePageKey(raw: string): { pageKey: string; pageLabel: string } {
  const key = cleanText(raw, 64).toLowerCase().replace(/[^a-z0-9:_-]/g, '');
  if (!key) return { pageKey: 'home', pageLabel: 'Home' };
  if (ALLOWED_PAGE_LABELS[key]) {
    return { pageKey: key, pageLabel: ALLOWED_PAGE_LABELS[key] };
  }
  if (key.startsWith('behance:')) {
    return { pageKey: key, pageLabel: cleanText(key.slice(8).replace(/-/g, ' '), 60) || 'Behance Project' };
  }
  return { pageKey: key.slice(0, 64), pageLabel: cleanText(key, 60) };
}

function parseRangeWindow(query: Request['query']): {
  range: string;
  start: Date;
  end: Date;
  prevStart: Date;
  prevEnd: Date;
  granularity: 'hourly' | 'daily' | 'weekly' | 'monthly';
} {
  const now = new Date();
  const rawRange = String(query['range'] || '7d').toLowerCase();
  const rawGran = String(query['granularity'] || '').toLowerCase();

  let range = '7d';
  let start = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  let end = now;

  if (rawRange === 'today') {
    range = 'today';
    start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    end = now;
  } else if (rawRange === '24h') {
    range = '24h';
    start = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    end = now;
  } else if (rawRange === '30d') {
    range = '30d';
    start = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    end = now;
  } else if (rawRange === 'custom') {
    const fromParsed = query['from'] ? new Date(String(query['from'])) : null;
    const toParsed = query['to'] ? new Date(String(query['to'])) : null;
    if (
      fromParsed &&
      toParsed &&
      Number.isFinite(fromParsed.getTime()) &&
      Number.isFinite(toParsed.getTime()) &&
      fromParsed.getTime() <= toParsed.getTime()
    ) {
      range = 'custom';
      start = fromParsed;
      // If a YYYY-MM-DD date string was passed, include the entire end day
      const toStr = String(query['to']);
      if (/^\d{4}-\d{2}-\d{2}$/.test(toStr)) {
        end = new Date(toParsed.getTime() + 24 * 60 * 60 * 1000 - 1);
      } else {
        end = toParsed;
      }
      // Cap maximum query span at 366 days for safety
      const maxSpanMs = 366 * 24 * 60 * 60 * 1000;
      if (end.getTime() - start.getTime() > maxSpanMs) {
        start = new Date(end.getTime() - maxSpanMs);
      }
    }
  }

  const spanMs = Math.max(60 * 60 * 1000, end.getTime() - start.getTime());
  const prevEnd = start;
  const prevStart = new Date(start.getTime() - spanMs);

  let granularity: 'hourly' | 'daily' | 'weekly' | 'monthly';
  if (rawGran === 'hourly' || rawGran === 'daily' || rawGran === 'weekly' || rawGran === 'monthly') {
    granularity = rawGran;
  } else if (range === '24h' || range === 'today' || spanMs <= 48 * 60 * 60 * 1000) {
    granularity = 'hourly';
  } else if (spanMs > 120 * 24 * 60 * 60 * 1000) {
    granularity = 'monthly';
  } else if (spanMs > 45 * 24 * 60 * 60 * 1000) {
    granularity = 'weekly';
  } else {
    granularity = 'daily';
  }

  return { range, start, end, prevStart, prevEnd, granularity };
}

function calcGrowthPct(current: number, previous: number): number | null {
  if (previous <= 0) return null;
  return Math.round(((current - previous) / previous) * 1000) / 10;
}

function formatBucketKey(date: Date, granularity: 'hourly' | 'daily' | 'weekly' | 'monthly'): string {
  const iso = date.toISOString();
  if (granularity === 'hourly') return iso.slice(0, 13) + ':00';
  if (granularity === 'monthly') return iso.slice(0, 7);
  if (granularity === 'weekly') {
    const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
    const day = d.getUTCDay();
    const diff = day === 0 ? -6 : 1 - day;
    d.setUTCDate(d.getUTCDate() + diff);
    return d.toISOString().slice(0, 10);
  }
  return iso.slice(0, 10);
}

function formatBucketLabel(key: string, granularity: 'hourly' | 'daily' | 'weekly' | 'monthly'): string {
  if (granularity === 'hourly') {
    const d = new Date(key + ':00.000Z');
    return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' });
  }
  if (granularity === 'monthly') {
    const d = new Date(key + '-01T00:00:00Z');
    return d.toLocaleDateString('en-IN', { month: 'short', year: '2-digit', timeZone: 'UTC' });
  }
  const d = new Date(key + 'T00:00:00Z');
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

function buildEmptyBuckets(start: Date, end: Date, granularity: 'hourly' | 'daily' | 'weekly' | 'monthly') {
  const buckets: Array<{ key: string; label: string; visits: number; uniqueVisitors: number; pageViews: number }> = [];
  const seen = new Set<string>();
  const cur = new Date(start.getTime());
  const stepMs =
    granularity === 'hourly'
      ? 60 * 60 * 1000
      : granularity === 'daily'
        ? 24 * 60 * 60 * 1000
        : granularity === 'weekly'
          ? 7 * 24 * 60 * 60 * 1000
          : 28 * 24 * 60 * 60 * 1000;

  let safety = 0;
  while (cur.getTime() <= end.getTime() && safety < 400) {
    safety++;
    const key = formatBucketKey(cur, granularity);
    if (!seen.has(key)) {
      seen.add(key);
      buckets.push({
        key,
        label: formatBucketLabel(key, granularity),
        visits: 0,
        uniqueVisitors: 0,
        pageViews: 0,
      });
    }
    cur.setTime(cur.getTime() + stepMs);
  }
  const endKey = formatBucketKey(end, granularity);
  if (!seen.has(endKey)) {
    buckets.push({
      key: endKey,
      label: formatBucketLabel(endKey, granularity),
      visits: 0,
      uniqueVisitors: 0,
      pageViews: 0,
    });
  }
  return buckets;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function createAnalyticsRouter() {
  const router = express.Router();

  // Public privacy-conscious event ingestion (no cookies, no PII, no raw IP storage)
  router.post('/collect', analyticsIngestRateLimiter, async (req: Request, res: Response) => {
    try {
      const body = req.body as Record<string, unknown> | undefined;
      if (!body || typeof body !== 'object') {
        res.status(400).json({ error: 'Invalid payload.' });
        return;
      }

      const rawType = cleanText(body['eventType'], 32);
      if (!ALLOWED_EVENT_TYPES.has(rawType)) {
        res.status(400).json({ error: 'Unsupported event type.' });
        return;
      }

      const ua = cleanText(req.headers['user-agent'] || '', 300);
      const { deviceType, browserName, isBot } = parseUserAgent(ua);
      if (isBot) {
        res.status(204).end();
        return;
      }

      const rawSessionKey = cleanText(body['sessionId'], 80);
      if (!/^[a-zA-Z0-9_-]{8,72}$/.test(rawSessionKey)) {
        res.status(400).json({ error: 'Invalid session identifier.' });
        return;
      }

      const rawEventKey = cleanText(body['eventKey'], 120);
      const eventKey = /^[a-zA-Z0-9:_-]{8,110}$/.test(rawEventKey)
        ? rawEventKey
        : `${rawSessionKey}:${rawType}:${cleanText(body['pageKey'], 64)}:${Date.now()}`;

      const visitorHash = hashVisitorId(cleanText(body['visitorId'], 80), req, ua);
      const sessionKey = crypto
        .createHash('sha256')
        .update(`${getSalt()}:sid:${rawSessionKey}`)
        .digest('hex')
        .slice(0, 32);

      const { pageKey, pageLabel } = normalizePageKey(cleanText(body['pageKey'], 64));
      const customLabel = cleanText(body['pageLabel'], 80) || pageLabel;
      const target = cleanText(body['target'], 80).replace(/[^a-zA-Z0-9:._-]/g, '');
      const durationSecRaw = Number(body['durationSeconds']);
      const durationSeconds =
        Number.isFinite(durationSecRaw) && durationSecRaw >= 0 ? Math.min(Math.round(durationSecRaw), 14400) : 0;

      const isReturningFlag = body['isReturning'] === true ? 1 : 0;
      const hostHeader = getHeaderString(req, 'x-forwarded-host') || getHeaderString(req, 'host');
      const ref = classifyReferrer(cleanText(body['referrer'], 500), hostHeader);
      const geo = extractVerifiedGeoFromHeaders(req);

      // Safe small metadata (never accepts raw free-text PII)
      const safeMeta: Record<string, string> = {};
      if (body['meta'] && typeof body['meta'] === 'object') {
        const m = body['meta'] as Record<string, unknown>;
        if (typeof m['project'] === 'string') safeMeta['project'] = cleanText(m['project'], 60);
        if (typeof m['filter'] === 'string') safeMeta['filter'] = cleanText(m['filter'], 40);
        if (typeof m['placement'] === 'string') safeMeta['placement'] = cleanText(m['placement'], 40);
      }

      const now = new Date();

      // Determine whether this visitor existed before (only when inserting a new session)
      const existingSession = await db
        .select({ id: analyticsSessions.id })
        .from(analyticsSessions)
        .where(eq(analyticsSessions.sessionKey, sessionKey))
        .limit(1);

      let isNewSession = existingSession.length === 0;
      if (isNewSession) {
        let returning = isReturningFlag;
        if (!returning) {
          const priorVisitor = await db
            .select({ id: analyticsSessions.id })
            .from(analyticsSessions)
            .where(eq(analyticsSessions.visitorHash, visitorHash))
            .limit(1);
          if (priorVisitor.length > 0) returning = 1;
        }
        await db
          .insert(analyticsSessions)
          .values({
            sessionKey,
            visitorHash,
            isReturning: returning,
            startedAt: now,
            lastSeenAt: now,
            durationSeconds,
            pageViews: 0,
            entryPage: pageKey,
            referrerSource: ref.source,
            referrerUrl: ref.url,
            referrerHost: ref.host,
            countryCode: geo.countryCode,
            countryName: geo.countryName,
            regionName: geo.regionName,
            cityName: geo.cityName,
            geoSource: geo.geoSource,
            deviceType,
            browserName,
            isBot: 0,
          })
          .onConflictDoNothing({ target: analyticsSessions.sessionKey });
      } else {
        await db
          .update(analyticsSessions)
          .set({
            lastSeenAt: now,
            durationSeconds: sql`GREATEST(${analyticsSessions.durationSeconds}, ${durationSeconds})`,
          })
          .where(eq(analyticsSessions.sessionKey, sessionKey));
      }

      if (rawType === 'heartbeat') {
        res.status(204).end();
        return;
      }

      // Deduplicated event insert
      const inserted = await db
        .insert(analyticsEvents)
        .values({
          eventKey,
          sessionKey,
          visitorHash,
          eventType: rawType,
          pageKey,
          pageLabel: customLabel,
          target,
          metaJson: JSON.stringify(safeMeta),
          createdAt: now,
        })
        .onConflictDoNothing({ target: analyticsEvents.eventKey })
        .returning({ id: analyticsEvents.id });

      if (inserted.length > 0 && (rawType === 'page_view' || rawType === 'project_view')) {
        await db
          .update(analyticsSessions)
          .set({
            pageViews: sql`${analyticsSessions.pageViews} + 1`,
            lastSeenAt: now,
            durationSeconds: sql`GREATEST(${analyticsSessions.durationSeconds}, ${durationSeconds})`,
          })
          .where(eq(analyticsSessions.sessionKey, sessionKey));
      }

      res.status(204).end();
    } catch (err) {
      console.error('Analytics collect error:', err instanceof Error ? err.message : err);
      res.status(500).json({ error: 'Unable to record event.' });
    }
  });

  // Protected owner-only analytics dashboard endpoint
  router.get('/dashboard', ownerRateLimiter, requireOwnerFirebaseAuth, async (req: Request, res: Response) => {
    try {
      const { range, start, end, prevStart, prevEnd, granularity } = parseRangeWindow(req.query);
      const now = new Date();
      const activeCutoff = new Date(now.getTime() - 5 * 60 * 1000);

      // Fixed rolling comparison windows (24h, 7d, 30d)
      const h24 = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const h48 = new Date(now.getTime() - 48 * 60 * 60 * 1000);
      const d7 = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      const d14 = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
      const d30 = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      const d60 = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000);

      const [
        curStatsRows,
        prevStatsRows,
        activeRows,
        growth24Rows,
        growth7Rows,
        growth30Rows,
        sessionWindowRows,
        eventWindowRows,
        telemetrySummaryRows,
        telemetryErrorsRows,
        apiPerfRows,
        overallMetaRows,
      ] = await Promise.all([
        // 1. Current window session summary
        db
          .select({
            totalVisits: sql<number>`count(*)::int`,
            uniqueVisitors: sql<number>`count(distinct ${analyticsSessions.visitorHash})::int`,
            newVisitors: sql<number>`count(distinct case when ${analyticsSessions.isReturning} = 0 then ${analyticsSessions.visitorHash} end)::int`,
            returningVisitors: sql<number>`count(distinct case when ${analyticsSessions.isReturning} = 1 then ${analyticsSessions.visitorHash} end)::int`,
            totalPageViews: sql<number>`coalesce(sum(${analyticsSessions.pageViews}), 0)::int`,
            avgDurationSec: sql<number>`coalesce(round(avg(nullif(${analyticsSessions.durationSeconds}, 0))), 0)::int`,
            engagedSessions: sql<number>`count(*) filter (where ${analyticsSessions.pageViews} >= 2 or ${analyticsSessions.durationSeconds} >= 30)::int`,
            verifiedGeoSessions: sql<number>`count(*) filter (where ${analyticsSessions.countryCode} <> '')::int`,
          })
          .from(analyticsSessions)
          .where(
            and(
              eq(analyticsSessions.isBot, 0),
              gte(analyticsSessions.startedAt, start),
              lte(analyticsSessions.startedAt, end),
            ),
          ),

        // 2. Previous equivalent window summary
        db
          .select({
            totalVisits: sql<number>`count(*)::int`,
            uniqueVisitors: sql<number>`count(distinct ${analyticsSessions.visitorHash})::int`,
            totalPageViews: sql<number>`coalesce(sum(${analyticsSessions.pageViews}), 0)::int`,
            avgDurationSec: sql<number>`coalesce(round(avg(nullif(${analyticsSessions.durationSeconds}, 0))), 0)::int`,
          })
          .from(analyticsSessions)
          .where(
            and(
              eq(analyticsSessions.isBot, 0),
              gte(analyticsSessions.startedAt, prevStart),
              lt(analyticsSessions.startedAt, prevEnd),
            ),
          ),

        // 3. Real-time active visitors (last 5 min)
        db
          .select({
            activeVisitors: sql<number>`count(distinct ${analyticsSessions.visitorHash})::int`,
            activeSessions: sql<number>`count(*)::int`,
          })
          .from(analyticsSessions)
          .where(and(eq(analyticsSessions.isBot, 0), gte(analyticsSessions.lastSeenAt, activeCutoff))),

        // 4. Rolling 24h vs previous 24h
        db
          .select({
            cur: sql<number>`count(*) filter (where ${analyticsSessions.startedAt} >= ${h24})::int`,
            prev: sql<number>`count(*) filter (where ${analyticsSessions.startedAt} >= ${h48} and ${analyticsSessions.startedAt} < ${h24})::int`,
          })
          .from(analyticsSessions)
          .where(and(eq(analyticsSessions.isBot, 0), gte(analyticsSessions.startedAt, h48))),

        // 5. Rolling 7d vs previous 7d
        db
          .select({
            cur: sql<number>`count(*) filter (where ${analyticsSessions.startedAt} >= ${d7})::int`,
            prev: sql<number>`count(*) filter (where ${analyticsSessions.startedAt} >= ${d14} and ${analyticsSessions.startedAt} < ${d7})::int`,
          })
          .from(analyticsSessions)
          .where(and(eq(analyticsSessions.isBot, 0), gte(analyticsSessions.startedAt, d14))),

        // 6. Rolling 30d vs previous 30d
        db
          .select({
            cur: sql<number>`count(*) filter (where ${analyticsSessions.startedAt} >= ${d30})::int`,
            prev: sql<number>`count(*) filter (where ${analyticsSessions.startedAt} >= ${d60} and ${analyticsSessions.startedAt} < ${d30})::int`,
          })
          .from(analyticsSessions)
          .where(and(eq(analyticsSessions.isBot, 0), gte(analyticsSessions.startedAt, d60))),

        // 7. Sessions in window (capped at 10k rows for safe in-memory bucketing, peak hours, geo & referrers)
        db
          .select({
            startedAt: analyticsSessions.startedAt,
            visitorHash: analyticsSessions.visitorHash,
            pageViews: analyticsSessions.pageViews,
            referrerSource: analyticsSessions.referrerSource,
            referrerUrl: analyticsSessions.referrerUrl,
            referrerHost: analyticsSessions.referrerHost,
            countryCode: analyticsSessions.countryCode,
            countryName: analyticsSessions.countryName,
            regionName: analyticsSessions.regionName,
            cityName: analyticsSessions.cityName,
            geoSource: analyticsSessions.geoSource,
            deviceType: analyticsSessions.deviceType,
            browserName: analyticsSessions.browserName,
          })
          .from(analyticsSessions)
          .where(
            and(
              eq(analyticsSessions.isBot, 0),
              gte(analyticsSessions.startedAt, start),
              lte(analyticsSessions.startedAt, end),
            ),
          )
          .orderBy(desc(analyticsSessions.startedAt))
          .limit(10000),

        // 8. Events in window (page views, project views, CTA clicks, form submits, resume)
        db
          .select({
            eventType: analyticsEvents.eventType,
            pageKey: analyticsEvents.pageKey,
            pageLabel: analyticsEvents.pageLabel,
            target: analyticsEvents.target,
            visitorHash: analyticsEvents.visitorHash,
            createdAt: analyticsEvents.createdAt,
          })
          .from(analyticsEvents)
          .where(and(gte(analyticsEvents.createdAt, start), lte(analyticsEvents.createdAt, end)))
          .orderBy(desc(analyticsEvents.createdAt))
          .limit(20000),

        // 9. Technical telemetry summary in window
        db
          .select({
            totalRequests: sql<number>`count(*)::int`,
            errorCount: sql<number>`count(*) filter (where ${httpTelemetryLogs.statusCode} >= 400)::int`,
            err404: sql<number>`count(*) filter (where ${httpTelemetryLogs.statusCode} = 404)::int`,
            err500: sql<number>`count(*) filter (where ${httpTelemetryLogs.statusCode} = 500)::int`,
            err504: sql<number>`count(*) filter (where ${httpTelemetryLogs.statusCode} = 504)::int`,
            err4xxOther: sql<number>`count(*) filter (where ${httpTelemetryLogs.statusCode} >= 400 and ${httpTelemetryLogs.statusCode} < 500 and ${httpTelemetryLogs.statusCode} <> 404)::int`,
            err5xxOther: sql<number>`count(*) filter (where ${httpTelemetryLogs.statusCode} >= 500 and ${httpTelemetryLogs.statusCode} <> 500 and ${httpTelemetryLogs.statusCode} <> 504)::int`,
            apiRequests: sql<number>`count(*) filter (where ${httpTelemetryLogs.category} like 'api%')::int`,
            apiErrors: sql<number>`count(*) filter (where ${httpTelemetryLogs.category} = 'api_error')::int`,
            avgLatencyMs: sql<number>`coalesce(round(avg(${httpTelemetryLogs.durationMs})), 0)::int`,
            p95LatencyMs: sql<number>`coalesce(round(percentile_cont(0.95) within group (order by ${httpTelemetryLogs.durationMs})), 0)::int`,
          })
          .from(httpTelemetryLogs)
          .where(and(gte(httpTelemetryLogs.createdAt, start), lte(httpTelemetryLogs.createdAt, end))),

        // 10. Recent HTTP errors (sanitized, no headers/bodies/stack traces)
        db
          .select({
            id: httpTelemetryLogs.id,
            method: httpTelemetryLogs.method,
            path: httpTelemetryLogs.path,
            statusCode: httpTelemetryLogs.statusCode,
            durationMs: httpTelemetryLogs.durationMs,
            category: httpTelemetryLogs.category,
            errorKind: httpTelemetryLogs.errorKind,
            createdAt: httpTelemetryLogs.createdAt,
          })
          .from(httpTelemetryLogs)
          .where(
            and(
              gte(httpTelemetryLogs.createdAt, start),
              lte(httpTelemetryLogs.createdAt, end),
              gte(httpTelemetryLogs.statusCode, 400),
            ),
          )
          .orderBy(desc(httpTelemetryLogs.createdAt))
          .limit(60),

        // 11. Top routes by traffic/latency
        db
          .select({
            path: httpTelemetryLogs.path,
            method: httpTelemetryLogs.method,
            count: sql<number>`count(*)::int`,
            errors: sql<number>`count(*) filter (where ${httpTelemetryLogs.statusCode} >= 400)::int`,
            avgMs: sql<number>`coalesce(round(avg(${httpTelemetryLogs.durationMs})), 0)::int`,
            p95Ms: sql<number>`coalesce(round(percentile_cont(0.95) within group (order by ${httpTelemetryLogs.durationMs})), 0)::int`,
            maxMs: sql<number>`coalesce(max(${httpTelemetryLogs.durationMs}), 0)::int`,
          })
          .from(httpTelemetryLogs)
          .where(and(gte(httpTelemetryLogs.createdAt, start), lte(httpTelemetryLogs.createdAt, end)))
          .groupBy(httpTelemetryLogs.path, httpTelemetryLogs.method)
          .orderBy(desc(sql`count(*)`))
          .limit(25),

        // 12. Lifetime collection metadata
        db
          .select({
            firstSessionAt: sql<string | null>`min(${analyticsSessions.startedAt})::text`,
            totalLifetimeSessions: sql<number>`count(*)::int`,
            totalGeoVerifiedLifetime: sql<number>`count(*) filter (where ${analyticsSessions.countryCode} <> '')::int`,
          })
          .from(analyticsSessions)
          .where(ne(analyticsSessions.isBot, 1)),
      ]);

      const cur = curStatsRows[0] || {
        totalVisits: 0,
        uniqueVisitors: 0,
        newVisitors: 0,
        returningVisitors: 0,
        totalPageViews: 0,
        avgDurationSec: 0,
        engagedSessions: 0,
        verifiedGeoSessions: 0,
      };
      const prev = prevStatsRows[0] || {
        totalVisits: 0,
        uniqueVisitors: 0,
        totalPageViews: 0,
        avgDurationSec: 0,
      };
      const active = activeRows[0] || { activeVisitors: 0, activeSessions: 0 };
      const g24 = growth24Rows[0] || { cur: 0, prev: 0 };
      const g7 = growth7Rows[0] || { cur: 0, prev: 0 };
      const g30 = growth30Rows[0] || { cur: 0, prev: 0 };
      const meta = overallMetaRows[0] || {
        firstSessionAt: null,
        totalLifetimeSessions: 0,
        totalGeoVerifiedLifetime: 0,
      };

      // Build timeseries buckets
      const buckets = buildEmptyBuckets(start, end, granularity);
      const bucketMap = new Map(buckets.map((b) => [b.key, b]));
      const bucketVisitors = new Map<string, Set<string>>();

      // Peak hour (IST) & weekday counters
      const hourCounts = new Array<number>(24).fill(0);
      const dayCounts = new Array<number>(7).fill(0);

      // Geography maps
      const countryMap = new Map<string, { code: string; name: string; visits: number; visitors: Set<string> }>();
      const regionCityMap = new Map<
        string,
        { countryCode: string; countryName: string; region: string; city: string; visits: number; visitors: Set<string> }
      >();
      let unknownGeoCount = 0;

      // Traffic sources & referral URLs
      const sourceCounts = new Map<string, { source: string; visits: number; visitors: Set<string> }>();
      const refUrlMap = new Map<string, { url: string; host: string; source: string; visits: number }>();

      // Devices & Browsers
      const deviceMap = new Map<string, number>();
      const browserMap = new Map<string, number>();

      for (const s of sessionWindowRows) {
        const dt = s.startedAt instanceof Date ? s.startedAt : new Date(s.startedAt);
        const key = formatBucketKey(dt, granularity);
        const b = bucketMap.get(key);
        if (b) {
          b.visits += 1;
          b.pageViews += Number(s.pageViews || 0);
          let set = bucketVisitors.get(key);
          if (!set) {
            set = new Set<string>();
            bucketVisitors.set(key, set);
          }
          set.add(s.visitorHash);
        }

        // Shift UTC -> IST (+5:30) for meaningful peak hour/day for PRARTS owner in India
        const istDate = new Date(dt.getTime() + 5.5 * 60 * 60 * 1000);
        hourCounts[istDate.getUTCHours()] += 1;
        dayCounts[istDate.getUTCDay()] += 1;

        if (s.countryCode) {
          let c = countryMap.get(s.countryCode);
          if (!c) {
            c = { code: s.countryCode, name: s.countryName || s.countryCode, visits: 0, visitors: new Set() };
            countryMap.set(s.countryCode, c);
          }
          c.visits += 1;
          c.visitors.add(s.visitorHash);

          const regKey = `${s.countryCode}|${s.regionName || ''}|${s.cityName || ''}`;
          let rc = regionCityMap.get(regKey);
          if (!rc) {
            rc = {
              countryCode: s.countryCode,
              countryName: s.countryName || s.countryCode,
              region: s.regionName || 'Unspecified Region',
              city: s.cityName || 'Unspecified City',
              visits: 0,
              visitors: new Set(),
            };
            regionCityMap.set(regKey, rc);
          }
          rc.visits += 1;
          rc.visitors.add(s.visitorHash);
        } else {
          unknownGeoCount += 1;
        }

        const srcName = s.referrerSource || 'Direct';
        let sc = sourceCounts.get(srcName);
        if (!sc) {
          sc = { source: srcName, visits: 0, visitors: new Set() };
          sourceCounts.set(srcName, sc);
        }
        sc.visits += 1;
        sc.visitors.add(s.visitorHash);

        if (s.referrerUrl) {
          let ru = refUrlMap.get(s.referrerUrl);
          if (!ru) {
            ru = { url: s.referrerUrl, host: s.referrerHost || srcName, source: srcName, visits: 0 };
            refUrlMap.set(s.referrerUrl, ru);
          }
          ru.visits += 1;
        }

        const dev = s.deviceType || 'Unknown';
        deviceMap.set(dev, (deviceMap.get(dev) || 0) + 1);

        const br = s.browserName || 'Other';
        browserMap.set(br, (browserMap.get(br) || 0) + 1);
      }

      for (const b of buckets) {
        b.uniqueVisitors = bucketVisitors.get(b.key)?.size || 0;
      }

      let peakHour: { hour: number; label: string; visits: number } | null = null;
      const maxHourVal = Math.max(...hourCounts);
      if (maxHourVal > 0) {
        const idx = hourCounts.indexOf(maxHourVal);
        const hrLabel = `${String(idx).padStart(2, '0')}:00 – ${String((idx + 1) % 24).padStart(2, '0')}:00 IST`;
        peakHour = { hour: idx, label: hrLabel, visits: maxHourVal };
      }

      let peakDay: { day: string; visits: number } | null = null;
      const maxDayVal = Math.max(...dayCounts);
      if (maxDayVal > 0) {
        const idx = dayCounts.indexOf(maxDayVal);
        peakDay = { day: WEEKDAYS[idx], visits: maxDayVal };
      }

      const hourlyDistribution = hourCounts.map((visits, hour) => ({
        hour,
        label: `${String(hour).padStart(2, '0')}h`,
        visits,
      }));

      const weekdayDistribution = dayCounts.map((visits, idx) => ({
        day: WEEKDAYS[idx],
        visits,
      }));

      const totalWindowVisits = sessionWindowRows.length;
      const verifiedGeoTotal = totalWindowVisits - unknownGeoCount;

      const countries = Array.from(countryMap.values())
        .map((c) => ({
          countryCode: c.code,
          countryName: c.name,
          visits: c.visits,
          uniqueVisitors: c.visitors.size,
          pctOfVerified: verifiedGeoTotal > 0 ? Math.round((c.visits / verifiedGeoTotal) * 1000) / 10 : 0,
          pctOfTotal: totalWindowVisits > 0 ? Math.round((c.visits / totalWindowVisits) * 1000) / 10 : 0,
        }))
        .sort((a, b) => b.visits - a.visits);

      const locations = Array.from(regionCityMap.values())
        .map((l) => ({
          countryCode: l.countryCode,
          countryName: l.countryName,
          region: l.region,
          city: l.city,
          visits: l.visits,
          uniqueVisitors: l.visitors.size,
          pctOfVerified: verifiedGeoTotal > 0 ? Math.round((l.visits / verifiedGeoTotal) * 1000) / 10 : 0,
        }))
        .sort((a, b) => b.visits - a.visits)
        .slice(0, 50);

      const sources = Array.from(sourceCounts.values())
        .map((s) => ({
          source: s.source,
          visits: s.visits,
          uniqueVisitors: s.visitors.size,
          pct: totalWindowVisits > 0 ? Math.round((s.visits / totalWindowVisits) * 1000) / 10 : 0,
        }))
        .sort((a, b) => b.visits - a.visits);

      const referralUrls = Array.from(refUrlMap.values())
        .map((r) => ({
          ...r,
          pct: totalWindowVisits > 0 ? Math.round((r.visits / totalWindowVisits) * 1000) / 10 : 0,
        }))
        .sort((a, b) => b.visits - a.visits)
        .slice(0, 30);

      const devices = Array.from(deviceMap.entries())
        .map(([name, count]) => ({
          name,
          count,
          pct: totalWindowVisits > 0 ? Math.round((count / totalWindowVisits) * 1000) / 10 : 0,
        }))
        .sort((a, b) => b.count - a.count);

      const browsers = Array.from(browserMap.entries())
        .map(([name, count]) => ({
          name,
          count,
          pct: totalWindowVisits > 0 ? Math.round((count / totalWindowVisits) * 1000) / 10 : 0,
        }))
        .sort((a, b) => b.count - a.count);

      // Page performance, case studies, & conversion CTAs
      const pageMap = new Map<
        string,
        { pageKey: string; pageLabel: string; views: number; visitors: Set<string>; isCaseStudy: boolean }
      >();
      const ctaMap = new Map<string, { target: string; count: number; visitors: Set<string> }>();
      let totalPageEvents = 0;

      for (const e of eventWindowRows) {
        if (e.eventType === 'page_view' || e.eventType === 'project_view') {
          totalPageEvents += 1;
          let p = pageMap.get(e.pageKey);
          if (!p) {
            p = {
              pageKey: e.pageKey,
              pageLabel: e.pageLabel || ALLOWED_PAGE_LABELS[e.pageKey] || e.pageKey,
              views: 0,
              visitors: new Set(),
              isCaseStudy: e.eventType === 'project_view' || e.pageKey.startsWith('case-study:') || e.pageKey.startsWith('behance:'),
            };
            pageMap.set(e.pageKey, p);
          }
          p.views += 1;
          p.visitors.add(e.visitorHash);
        } else {
          const ctaKey =
            e.eventType === 'resume_open'
              ? 'resume-open'
              : e.eventType === 'resume_download'
                ? 'resume-pdf'
                : e.eventType === 'form_submit'
                  ? 'hire-form-submit'
                  : e.target || e.eventType;
          let c = ctaMap.get(ctaKey);
          if (!c) {
            c = { target: ctaKey, count: 0, visitors: new Set() };
            ctaMap.set(ctaKey, c);
          }
          c.count += 1;
          c.visitors.add(e.visitorHash);
        }
      }

      const pages = Array.from(pageMap.values())
        .map((p) => ({
          pageKey: p.pageKey,
          pageLabel: p.pageLabel,
          views: p.views,
          uniqueVisitors: p.visitors.size,
          isCaseStudy: p.isCaseStudy,
          sharePct: totalPageEvents > 0 ? Math.round((p.views / totalPageEvents) * 1000) / 10 : 0,
        }))
        .sort((a, b) => b.views - a.views);

      const projects = pages.filter((p) => p.isCaseStudy);

      const conversions = Array.from(ctaMap.values())
        .map((c) => ({
          target: c.target,
          count: c.count,
          uniqueVisitors: c.visitors.size,
        }))
        .sort((a, b) => b.count - a.count);

      // Error timeseries by bucket
      const errorBuckets = buildEmptyBuckets(start, end, granularity).map((b) => ({
        key: b.key,
        label: b.label,
        err404: 0,
        err500: 0,
        err504: 0,
        other: 0,
      }));
      const errBucketMap = new Map(errorBuckets.map((b) => [b.key, b]));
      for (const er of telemetryErrorsRows) {
        const dt = er.createdAt instanceof Date ? er.createdAt : new Date(er.createdAt);
        const eb = errBucketMap.get(formatBucketKey(dt, granularity));
        if (!eb) continue;
        if (er.statusCode === 404) eb.err404 += 1;
        else if (er.statusCode === 500) eb.err500 += 1;
        else if (er.statusCode === 504) eb.err504 += 1;
        else eb.other += 1;
      }

      const tech = telemetrySummaryRows[0] || {
        totalRequests: 0,
        errorCount: 0,
        err404: 0,
        err500: 0,
        err504: 0,
        err4xxOther: 0,
        err5xxOther: 0,
        apiRequests: 0,
        apiErrors: 0,
        avgLatencyMs: 0,
        p95LatencyMs: 0,
      };

      res.json({
        window: {
          range,
          granularity,
          start: start.toISOString(),
          end: end.toISOString(),
          prevStart: prevStart.toISOString(),
          prevEnd: prevEnd.toISOString(),
        },
        overview: {
          totalVisits: Number(cur.totalVisits),
          uniqueVisitors: Number(cur.uniqueVisitors),
          newVisitors: Number(cur.newVisitors),
          returningVisitors: Number(cur.returningVisitors),
          totalPageViews: Number(cur.totalPageViews),
          avgSessionDurationSec: Number(cur.avgDurationSec),
          engagedRatePct:
            Number(cur.totalVisits) > 0
              ? Math.round((Number(cur.engagedSessions) / Number(cur.totalVisits)) * 1000) / 10
              : 0,
          activeVisitors: Number(active.activeVisitors),
          activeSessions: Number(active.activeSessions),
          periodGrowth: {
            visitsPct: calcGrowthPct(Number(cur.totalVisits), Number(prev.totalVisits)),
            visitorsPct: calcGrowthPct(Number(cur.uniqueVisitors), Number(prev.uniqueVisitors)),
            pageViewsPct: calcGrowthPct(Number(cur.totalPageViews), Number(prev.totalPageViews)),
            durationPct: calcGrowthPct(Number(cur.avgDurationSec), Number(prev.avgDurationSec)),
          },
          rollingGrowth: {
            h24: { current: Number(g24.cur), previous: Number(g24.prev), pct: calcGrowthPct(Number(g24.cur), Number(g24.prev)) },
            d7: { current: Number(g7.cur), previous: Number(g7.prev), pct: calcGrowthPct(Number(g7.cur), Number(g7.prev)) },
            d30: { current: Number(g30.cur), previous: Number(g30.prev), pct: calcGrowthPct(Number(g30.cur), Number(g30.prev)) },
          },
        },
        traffic: {
          timeseries: buckets,
          peakHour,
          peakDay,
          hourlyDistribution,
          weekdayDistribution,
          devices,
          browsers,
        },
        geography: {
          countries,
          locations,
          verifiedCount: verifiedGeoTotal,
          unknownCount: unknownGeoCount,
          coveragePct: totalWindowVisits > 0 ? Math.round((verifiedGeoTotal / totalWindowVisits) * 1000) / 10 : 0,
        },
        sources: {
          channels: sources,
          referralUrls,
        },
        content: {
          pages,
          projects,
          conversions,
          totalPageEvents,
        },
        technical: {
          totalRequests: Number(tech.totalRequests),
          errorCount: Number(tech.errorCount),
          errorRatePct:
            Number(tech.totalRequests) > 0
              ? Math.round((Number(tech.errorCount) / Number(tech.totalRequests)) * 1000) / 10
              : 0,
          err404: Number(tech.err404),
          err500: Number(tech.err500),
          err504: Number(tech.err504),
          err4xxOther: Number(tech.err4xxOther),
          err5xxOther: Number(tech.err5xxOther),
          apiRequests: Number(tech.apiRequests),
          apiErrors: Number(tech.apiErrors),
          avgLatencyMs: Number(tech.avgLatencyMs),
          p95LatencyMs: Number(tech.p95LatencyMs),
          errorSeries: errorBuckets,
          recentErrors: telemetryErrorsRows.map((r) => ({
            id: r.id,
            method: r.method,
            path: r.path,
            statusCode: r.statusCode,
            durationMs: r.durationMs,
            category: r.category,
            errorKind: r.errorKind,
            createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
          })),
          routes: apiPerfRows.map((r) => ({
            path: r.path,
            method: r.method,
            count: Number(r.count),
            errors: Number(r.errors),
            avgMs: Number(r.avgMs),
            p95Ms: Number(r.p95Ms),
            maxMs: Number(r.maxMs),
          })),
        },
        availability: {
          firstTrackedAt: meta.firstSessionAt || null,
          totalLifetimeSessions: Number(meta.totalLifetimeSessions),
          geoHeadersAvailable: Number(meta.totalGeoVerifiedLifetime) > 0,
          geoVerifiedLifetime: Number(meta.totalGeoVerifiedLifetime),
          privacyNotes: [
            'No raw IP addresses, emails, names, or third-party cookies are stored.',
            'Visitors are anonymized with a salted SHA-256 hash; Do Not Track (DNT) is honored.',
            'Locations are recorded only when verified reverse-proxy/CDN geo headers are present—never guessed.',
            'HTTP diagnostics omit headers, tokens, query secrets, request bodies, and stack traces.',
          ],
        },
      });
    } catch (err) {
      console.error('Analytics dashboard query failed:', err instanceof Error ? err.message : err);
      res.status(500).json({ error: 'Failed to load analytics data.' });
    }
  });

  return router;
}
