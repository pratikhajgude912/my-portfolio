import { eq, or } from 'drizzle-orm';
import {
  AI_MODEL_NAME,
  analyzeJobWithGemini,
  buildVerifiedApplicationFields,
  detectBaselineMissingInfo,
  isGeminiConfigured,
  prepareApplicationWithGemini,
} from './ai.ts';
import {
  applications,
  db,
  DEFAULT_HIGH_MATCH_THRESHOLD,
  ensureInitialized,
  getProfile,
  integrationSettings,
  jobs,
  recordAuditLog,
  safeJsonValue,
} from './db.ts';
import type { RegionBucket, SourceCategory } from './db.ts';
import {
  buildDedupeKey,
  DEFAULT_OUTBOUND_MAX_BYTES,
  DEFAULT_OUTBOUND_MAX_REDIRECTS,
  DEFAULT_OUTBOUND_TIMEOUT_MS,
  isJobExpired,
  normalizeHostname,
  normalizeJobUrl,
  OutboundUrlBlockedError,
  ResponseTooLargeError,
  safeOutboundRequest,
  type SafeOutboundRequestOptions,
  type SafeOutboundResponse,
  stripHtmlToText,
  validateOutboundUrl,
} from './security.ts';
import { sendWhatsAppNotification } from './whatsapp.ts';

export interface DiscoveredCandidate {
  externalId: string;
  companyName: string;
  title: string;
  jobUrl: string;
  location: string;
  workMode: string;
  salaryInfo: string;
  experienceRequired: string;
  postedAt: string;
  expiresAt: string;
  descriptionText: string;
  sourceName: string;
  sourceCategory?: SourceCategory;
  sourcePriority?: number;
  sourceId?: number | null;
}

export interface EmailParseResult {
  candidates: DiscoveredCandidate[];
  parseErrors: string[];
  detectedPlatform: string;
}

export function buildPrivateApprovalUrl(jobId: number): string {
  const base = (process.env['APP_URL'] || process.env['PUBLIC_APP_URL'] || '').trim().replace(/\/+$/, '');
  const path = `/job-assistant?section=approvals&jobId=${jobId}`;
  return base ? `${base}${path}` : path;
}

export async function fetchWithRetry(
  url: string,
  options: SafeOutboundRequestOptions = {},
  maxAttempts = 3,
): Promise<SafeOutboundResponse> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const resp = await safeOutboundRequest(url, {
        timeoutMs: DEFAULT_OUTBOUND_TIMEOUT_MS,
        maxRedirects: DEFAULT_OUTBOUND_MAX_REDIRECTS,
        maxBytes: DEFAULT_OUTBOUND_MAX_BYTES,
        ...options,
      });
      if (resp.ok || (resp.status < 500 && resp.status !== 429) || attempt === maxAttempts) {
        return resp;
      }
      lastError = new Error(`HTTP ${resp.status}`);
    } catch (err) {
      if (err instanceof OutboundUrlBlockedError || err instanceof ResponseTooLargeError) {
        throw err;
      }
      lastError = err;
      if (attempt === maxAttempts) throw err;
    }
    await new Promise((r) => setTimeout(r, 800 * attempt));
  }
  throw lastError instanceof Error ? lastError : new Error('Network request failed');
}

const DESIGN_TITLE_KEYWORDS = [
  'graphic designer',
  'creative designer',
  'visual designer',
  'ui/ux',
  'ui designer',
  'ux designer',
  'product designer',
  'presentation designer',
  'powerpoint',
  'brand designer',
  'branding',
  'packaging designer',
  'social media designer',
  'communication designer',
  'visual communication',
  'illustrator',
  'design',
];

function isRelevantDesignTitle(title: string, extraKeywords?: string[]): boolean {
  const lower = title.toLowerCase();
  const list = extraKeywords && extraKeywords.length > 0 ? extraKeywords : DESIGN_TITLE_KEYWORDS;
  return list.some((kw) => lower.includes(kw.toLowerCase()));
}

export function classifySourceCategory(
  sourceName: string,
  jobUrl: string,
  sourceType?: string,
): { category: SourceCategory; priority: number } {
  const nameLower = (sourceName || '').toLowerCase();

  const typeLower = (sourceType || '').toLowerCase();

  let urlHostname = '';
  try {
    const parsedUrl = new URL(jobUrl);
    if (parsedUrl.protocol === 'https:' || parsedUrl.protocol === 'http:') {
      urlHostname = normalizeHostname(parsedUrl.hostname);
    }
  } catch {
    // Invalid URLs are not used for platform classification.
  }

  if (
    nameLower.includes('linkedin') ||
    urlHostname === 'linkedin.com' ||
    urlHostname.endsWith('.linkedin.com')
  ) {
    return { category: 'LinkedIn', priority: 1 };
  }
  if (
    nameLower.includes('naukri') ||
    urlHostname === 'naukri.com' ||
    urlHostname.endsWith('.naukri.com')
  ) {
    return { category: 'Naukri', priority: 2 };
  }
  if (
    ['greenhouse_api', 'lever_api', 'career_page_feed', 'rss_atom'].includes(typeLower) ||
    nameLower.includes('career') ||
    nameLower.includes('greenhouse') ||
    nameLower.includes('lever')
  ) {
    return { category: 'Company Careers', priority: 3 };
  }
  if (
    ['remotive_api', 'arbeitnow_api'].includes(typeLower) ||
    nameLower.includes('remotive') ||
    nameLower.includes('arbeitnow') ||
    nameLower.includes('public feed')
  ) {
    return { category: 'Public Feeds', priority: 4 };
  }
  return { category: 'Manual Entries', priority: 5 };
}

export function classifyRegionBucket(location: string, workMode: string, descriptionText: string): RegionBucket {
  const loc = (location || '').toLowerCase();
  const mode = (workMode || '').toLowerCase();
  const desc = (descriptionText || '').toLowerCase();
  const combined = `${loc} ${mode} ${desc}`;

  const indiaPattern =
    /\b(india|pune|mumbai|bengaluru|bangalore|delhi|new delhi|ncr|gurgaon|gurugram|noida|hyderabad|chennai|kolkata|ahmedabad|solapur|nagpur|nashik|kochi|jaipur|indore|chandigarh|mohali|thiruvananthapuram|pan india|maharashtra|karnataka|tamil nadu|telangana)\b/i;

  if (indiaPattern.test(loc) || (indiaPattern.test(desc) && !/\b(us only|usa only|uk only|eu only)\b/i.test(combined))) {
    return 'India';
  }

  const restrictedPattern =
    /\b(us only|usa only|united states only|u\.s\. only|us citizens|must reside in the us|must be located in the us|uk only|eu only|europe only|canada only|australia only|germany only|emea only|americas only|latam only)\b/i;
  if (restrictedPattern.test(combined)) {
    return 'Outside India / Restricted';
  }

  const isRemote = mode.includes('remote') || /\bremote\b/i.test(loc) || /\b(fully remote|100% remote|work from anywhere)\b/i.test(desc);
  const intlEligiblePattern =
    /\b(worldwide|anywhere|global|international|work from anywhere|apac|asia|india accepted|open to india|remote - anywhere)\b/i;

  if (isRemote && intlEligiblePattern.test(combined)) {
    return 'International Remote (India Eligible)';
  }

  if (loc && !isRemote) {
    return 'Outside India / Restricted';
  }

  return 'Unclassified';
}

function detectWorkMode(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower.includes('remote') || lower.includes('work from home') || lower.includes('wfh')) return 'Remote';
  if (lower.includes('hybrid')) return 'Hybrid';
  if (lower.includes('on-site') || lower.includes('onsite') || lower.includes('in-office') || lower.includes('work from office')) {
    return 'On-site';
  }
  return 'Not specified';
}

function extractXmlTag(block: string, tag: string): string {
  const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const m = block.match(re);
  if (!m) return '';
  return m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim();
}

function extractAtomLink(block: string): string {
  const alt = block.match(/<link[^>]+href=["']([^"']+)["'][^>]*>/i);
  if (alt) return alt[1].trim();
  return extractXmlTag(block, 'link');
}

function parseRssOrAtom(xml: string, sourceName: string, sourceId: number | null): DiscoveredCandidate[] {
  const results: DiscoveredCandidate[] = [];
  const itemMatches = xml.match(/<item\b[\s\S]*?<\/item>/gi) || xml.match(/<entry\b[\s\S]*?<\/entry>/gi) || [];
  for (const item of itemMatches.slice(0, 30)) {
    const rawTitle = stripHtmlToText(extractXmlTag(item, 'title'));
    const link = extractAtomLink(item);
    const rawDesc = extractXmlTag(item, 'description') || extractXmlTag(item, 'content') || extractXmlTag(item, 'summary');
    const desc = stripHtmlToText(rawDesc);
    const pubDate = extractXmlTag(item, 'pubDate') || extractXmlTag(item, 'published') || extractXmlTag(item, 'updated');
    const guid = extractXmlTag(item, 'guid') || extractXmlTag(item, 'id') || link;
    if (!rawTitle || !link) continue;

    let title = rawTitle;
    let companyName = stripHtmlToText(extractXmlTag(item, 'company') || extractXmlTag(item, 'author') || '');
    if (!companyName && /\s+at\s+/i.test(rawTitle)) {
      const idx = rawTitle.search(/\s+at\s+/i);
      title = rawTitle.slice(0, idx).trim();
      companyName = rawTitle.slice(idx).replace(/^\s+at\s+/i, '').trim();
    } else if (!companyName && rawTitle.includes(' - ')) {
      const parts = rawTitle.split(' - ');
      companyName = parts[0].trim();
      title = parts.slice(1).join(' - ').trim();
    }
    if (!companyName) companyName = sourceName;
    if (!isRelevantDesignTitle(title)) continue;

    const { category, priority } = classifySourceCategory(sourceName, link, 'rss_atom');
    results.push({
      externalId: guid,
      companyName,
      title,
      jobUrl: link,
      location: stripHtmlToText(extractXmlTag(item, 'location') || ''),
      workMode: detectWorkMode(`${rawTitle} ${desc}`),
      salaryInfo: '',
      experienceRequired: extractExperienceFromText(desc),
      postedAt: pubDate,
      expiresAt: '',
      descriptionText: desc,
      sourceName,
      sourceCategory: category,
      sourcePriority: priority,
      sourceId,
    });
  }
  return results;
}

function extractExperienceFromText(text: string): string {
  const m = text.match(
    /(?:experience|exp)?\s*:?\s*(\d{1,2}\s*(?:-|to|–)\s*\d{1,2}\s*(?:yrs?|years?)|\d{1,2}\+\s*(?:yrs?|years?))/i,
  );
  return m ? m[1].replace(/\s+/g, ' ').trim() : '';
}

function extractSalaryFromText(text: string): string {
  const m = text.match(
    /(?:salary|ctc|compensation)?\s*:?\s*((?:₹|rs\.?|inr|usd|\$|eur|€)\s*[\d,.]+\s*(?:-|to|–)?\s*[\d,.]*\s*(?:lpa|lacs?\s*p\.?a\.?|lakhs?|k|m|per\s*annum|\/yr|\/year)?|\d{1,2}\s*(?:-|to|–)\s*\d{1,2}\s*(?:lpa|lacs?\s*p\.?a\.?|lakhs?))/i,
  );
  return m ? m[1].replace(/\s+/g, ' ').trim() : '';
}

function extractJsonLdJobPosting(html: string, url: string, sourceName: string): DiscoveredCandidate | null {
  const scripts = [...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  for (const match of scripts) {
    try {
      const parsed = JSON.parse(match[1].trim()) as unknown;
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const obj of items) {
        if (!obj || typeof obj !== 'object') continue;
        const rec = obj as Record<string, unknown>;
        const graph = Array.isArray(rec['@graph']) ? (rec['@graph'] as Record<string, unknown>[]) : [rec];
        for (const node of graph) {
          if (node['@type'] === 'JobPosting') {
            const title = String(node['title'] || '').trim();
            const org = (node['hiringOrganization'] as Record<string, unknown> | undefined)?.['name'];
            const companyName = String(org || '').trim() || new URL(url).hostname;
            const desc = stripHtmlToText(String(node['description'] || ''));
            const jobLoc = node['jobLocation'] as Record<string, unknown> | Array<Record<string, unknown>> | undefined;
            const locObj = Array.isArray(jobLoc) ? jobLoc[0] : jobLoc;
            const addr = (locObj?.['address'] as Record<string, unknown> | undefined) || {};
            const location = [addr['addressLocality'], addr['addressRegion'], addr['addressCountry']].filter(Boolean).join(', ');
            const salaryObj = node['baseSalary'] as Record<string, unknown> | undefined;
            const salaryVal = salaryObj?.['value'] as Record<string, unknown> | undefined;
            const salaryInfo = salaryVal
              ? [salaryObj?.['currency'], salaryVal['minValue'] || salaryVal['value'], salaryVal['maxValue'] ? `- ${salaryVal['maxValue']}` : '', salaryVal['unitText']]
                  .filter(Boolean)
                  .join(' ')
              : '';
            const { category, priority } = classifySourceCategory(sourceName, url, 'career_page_feed');
            return {
              externalId: String(node['identifier'] || url),
              companyName,
              title,
              jobUrl: url,
              location: location || (node['jobLocationType'] === 'TELECOMMUTE' ? 'Remote' : ''),
              workMode: node['jobLocationType'] === 'TELECOMMUTE' ? 'Remote' : detectWorkMode(desc),
              salaryInfo,
              experienceRequired: extractExperienceFromText(desc),
              postedAt: String(node['datePosted'] || ''),
              expiresAt: String(node['validThrough'] || ''),
              descriptionText: desc,
              sourceName,
              sourceCategory: category,
              sourcePriority: priority,
              sourceId: null,
            };
          }
        }
      }
    } catch {
      // ignore malformed JSON-LD
    }
  }
  return null;
}

export interface SourceRecordInput {
  id: number;
  name: string;
  sourceType: string;
  endpointUrl: string;
  configJson: string;
}

export async function fetchFromPermittedSource(sourceRow: SourceRecordInput): Promise<{
  candidates: DiscoveredCandidate[];
  error?: string;
}> {
  const sourceId = sourceRow.id;
  const sourceName = sourceRow.name;
  const sourceType = sourceRow.sourceType;
  const endpointUrl = sourceRow.endpointUrl;
  const config = safeJsonValue<Record<string, unknown>>(sourceRow.configJson || '{}', {});

  if (sourceType === 'email_alert_webhook' || sourceType === 'manual_url') {
    return { candidates: [] };
  }

  try {
    const validatedUrl = await validateOutboundUrl(endpointUrl);
    const resp = await fetchWithRetry(validatedUrl.toString(), {
      headers: {
        'User-Agent': 'PRARTS-Job-Assistant/1.0 (+authorized-feed-reader)',
        Accept: 'application/json, application/rss+xml, application/atom+xml, application/xml, text/html',
      },
      timeoutMs: DEFAULT_OUTBOUND_TIMEOUT_MS,
      maxRedirects: DEFAULT_OUTBOUND_MAX_REDIRECTS,
      maxBytes: DEFAULT_OUTBOUND_MAX_BYTES,
    });

    if (!resp.ok) {
      return {
        candidates: [],
        error: `Source returned HTTP ${resp.status}. Restricted portals must be added via authorized email alerts or manual paste.`,
      };
    }

    const contentType = (resp.headers.get('content-type') || '').toLowerCase();
    const rawBody = await resp.text();

    if (sourceType === 'remotive_api') {
      const data = JSON.parse(rawBody) as { jobs?: Array<Record<string, unknown>> };
      const list = Array.isArray(data.jobs) ? data.jobs : [];
      const candidates: DiscoveredCandidate[] = [];
      for (const j of list.slice(0, 25)) {
        const title = String(j['title'] || '').trim();
        if (!title || !isRelevantDesignTitle(title)) continue;
        const desc = stripHtmlToText(String(j['description'] || ''));
        const jobUrl = String(j['url'] || '');
        candidates.push({
          externalId: String(j['id'] || jobUrl),
          companyName: String(j['company_name'] || 'Unknown'),
          title,
          jobUrl,
          location: String(j['candidate_required_location'] || 'Remote'),
          workMode: 'Remote',
          salaryInfo: String(j['salary'] || ''),
          experienceRequired: extractExperienceFromText(desc),
          postedAt: String(j['publication_date'] || ''),
          expiresAt: '',
          descriptionText: desc,
          sourceName,
          sourceCategory: 'Public Feeds',
          sourcePriority: 4,
          sourceId,
        });
      }
      return { candidates };
    }

    if (sourceType === 'arbeitnow_api') {
      const data = JSON.parse(rawBody) as { data?: Array<Record<string, unknown>> };
      const list = Array.isArray(data.data) ? data.data : [];
      const keywords = Array.isArray(config['filterKeywords']) ? config['filterKeywords'].map(String) : undefined;
      const candidates: DiscoveredCandidate[] = [];
      for (const j of list) {
        const title = String(j['title'] || '').trim();
        if (!title || !isRelevantDesignTitle(title, keywords)) continue;
        const remote = Boolean(j['remote']);
        const desc = stripHtmlToText(String(j['description'] || ''));
        const jobUrl = String(j['url'] || '');
        candidates.push({
          externalId: String(j['slug'] || jobUrl),
          companyName: String(j['company_name'] || 'Unknown'),
          title,
          jobUrl,
          location: String(j['location'] || ''),
          workMode: remote ? 'Remote' : detectWorkMode(desc),
          salaryInfo: '',
          experienceRequired: extractExperienceFromText(desc),
          postedAt: j['created_at'] ? new Date(Number(j['created_at']) * 1000).toISOString() : '',
          expiresAt: '',
          descriptionText: desc,
          sourceName,
          sourceCategory: 'Public Feeds',
          sourcePriority: 4,
          sourceId,
        });
        if (candidates.length >= 20) break;
      }
      return { candidates };
    }

    if (sourceType === 'greenhouse_api') {
      const data = JSON.parse(rawBody) as { jobs?: Array<Record<string, unknown>> };
      const list = Array.isArray(data.jobs) ? data.jobs : [];
      const candidates: DiscoveredCandidate[] = [];
      for (const j of list) {
        const title = String(j['title'] || '').trim();
        if (!title || !isRelevantDesignTitle(title)) continue;
        const loc = (j['location'] as Record<string, unknown> | undefined)?.['name'];
        const desc = stripHtmlToText(String(j['content'] || ''));
        const jobUrl = String(j['absolute_url'] || '');
        candidates.push({
          externalId: String(j['id'] || jobUrl),
          companyName: sourceName.replace(/\s*greenhouse.*$/i, '').trim() || sourceName,
          title,
          jobUrl,
          location: String(loc || ''),
          workMode: detectWorkMode(`${String(loc || '')} ${desc}`),
          salaryInfo: extractSalaryFromText(desc),
          experienceRequired: extractExperienceFromText(desc),
          postedAt: String(j['updated_at'] || ''),
          expiresAt: '',
          descriptionText: desc,
          sourceName,
          sourceCategory: 'Company Careers',
          sourcePriority: 3,
          sourceId,
        });
      }
      return { candidates };
    }

    if (sourceType === 'lever_api') {
      const list = JSON.parse(rawBody) as Array<Record<string, unknown>>;
      const candidates: DiscoveredCandidate[] = [];
      for (const j of Array.isArray(list) ? list : []) {
        const title = String(j['text'] || '').trim();
        if (!title || !isRelevantDesignTitle(title)) continue;
        const cats = (j['categories'] as Record<string, unknown> | undefined) || {};
        const desc = stripHtmlToText(String(j['descriptionPlain'] || j['description'] || ''));
        const jobUrl = String(j['hostedUrl'] || j['applyUrl'] || '');
        candidates.push({
          externalId: String(j['id'] || jobUrl),
          companyName: sourceName.replace(/\s*lever.*$/i, '').trim() || sourceName,
          title,
          jobUrl,
          location: String(cats['location'] || ''),
          workMode: String(j['workplaceType'] || detectWorkMode(String(cats['location'] || ''))),
          salaryInfo: extractSalaryFromText(desc),
          experienceRequired: extractExperienceFromText(desc),
          postedAt: j['createdAt'] ? new Date(Number(j['createdAt'])).toISOString() : '',
          expiresAt: '',
          descriptionText: desc,
          sourceName,
          sourceCategory: 'Company Careers',
          sourcePriority: 3,
          sourceId,
        });
      }
      return { candidates };
    }

    if (sourceType === 'rss_atom' || contentType.includes('xml') || rawBody.trim().startsWith('<rss') || rawBody.trim().startsWith('<feed')) {
      return { candidates: parseRssOrAtom(rawBody, sourceName, sourceId) };
    }

    if (sourceType === 'career_page_feed') {
      const extracted = extractJsonLdJobPosting(rawBody, resp.url || validatedUrl.toString(), sourceName);
      if (extracted) {
        return { candidates: [{ ...extracted, sourceCategory: 'Company Careers', sourcePriority: 3, sourceId }] };
      }
      return {
        candidates: [],
        error: 'Career page did not expose RSS/Atom or schema.org JobPosting metadata. Use Manual Job URL + Description paste instead.',
      };
    }

    return { candidates: [], error: `Unsupported source_type: ${sourceType}` };
  } catch (err) {
    return {
      candidates: [],
      error: err instanceof Error ? err.message : 'Failed to fetch from permitted job source.',
    };
  }
}

export async function inspectManualJobUrl(rawUrl: string): Promise<{
  canonicalUrl: string;
  extracted: Partial<DiscoveredCandidate>;
  fetchNotice: string;
}> {
  const normalizedInput = normalizeJobUrl(rawUrl);
  const validated = await validateOutboundUrl(normalizedInput);
  const canonicalUrl = validated.toString();
  const host = normalizeHostname(validated.hostname);

  const isLinkedIn = host === 'linkedin.com' || host.endsWith('.linkedin.com');
  const isNaukri = host === 'naukri.com' || host.endsWith('.naukri.com');
  if (isLinkedIn || isNaukri) {
    return {
      canonicalUrl,
      extracted: { jobUrl: canonicalUrl },
      fetchNotice:
        'LinkedIn and Naukri pages restrict automated fetching. Please paste the job title, company, and description below, or import via your Job Alert Email.',
    };
  }

  try {
    const resp = await fetchWithRetry(canonicalUrl, {
      headers: {
        'User-Agent': 'PRARTS-Job-Assistant/1.0 (+single-url-metadata-reader)',
        Accept: 'text/html, application/json',
      },
      timeoutMs: DEFAULT_OUTBOUND_TIMEOUT_MS,
      maxRedirects: DEFAULT_OUTBOUND_MAX_REDIRECTS,
      maxBytes: DEFAULT_OUTBOUND_MAX_BYTES,
    });

    if (!resp.ok) {
      return {
        canonicalUrl,
        extracted: { jobUrl: canonicalUrl },
        fetchNotice: `Page returned HTTP ${resp.status}. Please enter or paste the job description manually below.`,
      };
    }

    const body = await resp.text();
    const resolvedUrl = resp.url || canonicalUrl;
    const jsonLd = extractJsonLdJobPosting(body, resolvedUrl, 'Manual Job URL');
    if (jsonLd) {
      return {
        canonicalUrl: resolvedUrl,
        extracted: jsonLd,
        fetchNotice: 'Structured JobPosting metadata extracted from the official page.',
      };
    }

    const titleMatch = body.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const metaDescMatch = body.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);
    return {
      canonicalUrl: resolvedUrl,
      extracted: {
        jobUrl: resolvedUrl,
        title: titleMatch ? stripHtmlToText(titleMatch[1]).slice(0, 140) : '',
        descriptionText: metaDescMatch ? stripHtmlToText(metaDescMatch[1]) : '',
      },
      fetchNotice: 'Basic page title extracted. Review or paste the full job description below for accurate AI matching.',
    };
  } catch (err) {
    if (err instanceof OutboundUrlBlockedError) {
      throw err;
    }
    if (err instanceof ResponseTooLargeError) {
      return {
        canonicalUrl,
        extracted: { jobUrl: canonicalUrl },
        fetchNotice: 'Remote page exceeded the 5 MB safety limit. Please paste the job details below to add and analyze.',
      };
    }
    return {
      canonicalUrl,
      extracted: { jobUrl: canonicalUrl },
      fetchNotice: 'Could not read remote page automatically. Paste the job details below to add and analyze.',
    };
  }
}


const NOISE_URL_PATTERN =
  /(unsubscribe|preferences|manage[-_]alerts|email[-_]settings|privacy|user-agreement|footer|feedback|\.(png|jpg|jpeg|gif|svg|css|js)(\?|$))/i;

function isGenuineJobUrl(rawUrl: string): boolean {
  let parsedUrl: URL;

  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return false;
  }

  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    return false;
  }

  const hostname = normalizeHostname(parsedUrl.hostname);
  const pathname = parsedUrl.pathname.toLowerCase();
  const urlParts = `${pathname}${parsedUrl.search}`;

  if (NOISE_URL_PATTERN.test(urlParts)) return false;

  const isDomainOrSubdomain = (domain: string) =>
    hostname === domain || hostname.endsWith(`.${domain}`);

  if (isDomainOrSubdomain('linkedin.com')) {
    return (
      pathname.startsWith('/jobs/view') ||
      pathname.startsWith('/comm/jobs/view') ||
      pathname.startsWith('/jobs/collections')
    );
  }

  if (isDomainOrSubdomain('naukri.com')) {
    return (
      pathname.startsWith('/job-listings') ||
      pathname.startsWith('/jd/')
    );
  }

  const trustedJobPlatform = [
    'greenhouse.io',
    'lever.co',
    'ashbyhq.com',
    'myworkdayjobs.com',
  ].some(isDomainOrSubdomain);

  const hasJobPath = /\/(?:careers?|jobs?)(?:\/|$)/i.test(pathname);

  return trustedJobPlatform || hasJobPath;
}


function preprocessEmailBody(rawInput: string): string {
  let normalized = String(rawInput || '').replace(/&amp;/gi, '&');
  normalized = normalized.replace(
    /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (_m, href, label) => {
      const cleanLabel = stripHtmlToText(String(label || '')).replace(/\s+/g, ' ').trim();
      const cleanHref = String(href || '').trim();
      return `\n${cleanLabel ? `${cleanLabel}\n` : ''}${cleanHref}\n`;
    },
  );
  return stripHtmlToText(normalized);
}

export function parseEmailAlertContent(
  rawEmailInput: string,
  platformHint?: string,
  emailMeta?: { subject?: string; from?: string },
): EmailParseResult {
  const parseErrors: string[] = [];
  const rawInput = String(rawEmailInput || '').trim();
  if (!rawInput) {
    return {
      candidates: [],
      parseErrors: ['Email body is empty. Supply plain-text or HTML job-alert email content.'],
      detectedPlatform: platformHint || 'Unknown',
    };
  }

  const text = preprocessEmailBody(rawInput);

  const senderText = emailMeta?.from || '';
  const senderMatch = senderText.match(/<([^<>]+)>/) || [null, senderText];
  const senderAddress = String(senderMatch[1] || '').trim();
  const senderDomain = senderAddress.includes('@')
    ? normalizeHostname(senderAddress.slice(senderAddress.lastIndexOf('@') + 1))
    : '';

  const subjectLower = (emailMeta?.subject || '').toLowerCase();

  let detectedPlatform = platformHint && platformHint !== 'auto' ? platformHint : '';

  if (!detectedPlatform) {
    if (
      senderDomain === 'naukri.com' ||
      senderDomain.endsWith('.naukri.com') ||
      subjectLower.includes('naukri job alert')
    ) {
      detectedPlatform = 'Naukri.com Job Alert';
    } else if (
      senderDomain === 'linkedin.com' ||
      senderDomain.endsWith('.linkedin.com') ||
      subjectLower.includes('linkedin job alert')
    ) {
      detectedPlatform = 'LinkedIn Job Alert';
    } else {
      detectedPlatform = 'Company Career Alert';
    }
  }


  const rawUrlMatches = [...text.matchAll(/https?:\/\/[^\s<>"')\]]+/gi)].map((m) =>
    m[0].replace(/[.,;!?]+$/, ''),
  );
  const validJobUrls: string[] = [];
  const skippedNonJobUrls: string[] = [];

  for (const candidateUrl of rawUrlMatches) {
    try {
      const parsed = new URL(candidateUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        parseErrors.push(`Skipped unsupported URL scheme: ${candidateUrl.slice(0, 80)}`);
        continue;
      }
      if (isGenuineJobUrl(candidateUrl)) {
        validJobUrls.push(normalizeJobUrl(candidateUrl));
      } else {
        skippedNonJobUrls.push(candidateUrl);
      }
    } catch {
      parseErrors.push(`Skipped malformed URL: ${candidateUrl.slice(0, 80)}`);
    }
  }

  const uniqueUrls = [...new Set(validJobUrls)].slice(0, 20);
  if (uniqueUrls.length === 0) {
    if (rawUrlMatches.length === 0) {
      parseErrors.push('No job URLs found in the email body.');
    } else {
      parseErrors.push(
        `Found ${rawUrlMatches.length} link(s), but none matched LinkedIn, Naukri, or company job listing URLs (${skippedNonJobUrls
          .slice(0, 2)
          .join(', ')}).`,
      );
    }
    return { candidates: [], parseErrors, detectedPlatform };
  }

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const urlIndices = uniqueUrls.map((u) => {
    const base = u.split('?')[0];
    return lines.findIndex((l) => l.includes(u) || l.includes(base));
  });

  const candidates: DiscoveredCandidate[] = [];
  for (let i = 0; i < uniqueUrls.length; i++) {
    const jobUrl = uniqueUrls[i];
    const urlIdx = urlIndices[i];
    const prevJobUrlIdx = i > 0 ? urlIndices[i - 1] : -1;
    const nextJobUrlIdx = i + 1 < urlIndices.length && urlIndices[i + 1] > urlIdx ? urlIndices[i + 1] : lines.length;

    const sliceStart =
      urlIdx >= 0 ? Math.max(prevJobUrlIdx >= 0 ? prevJobUrlIdx + 1 : 0, urlIdx - 7) : 0;
    const beforeLines = urlIdx >= 0 ? lines.slice(sliceStart, urlIdx).filter((l) => !/^https?:\/\//i.test(l)) : [];

    let sliceEnd = urlIdx >= 0 ? urlIdx + 1 : Math.min(lines.length, 8);
    if (urlIdx >= 0 && beforeLines.length <= 2) {
      const maxAfter = nextJobUrlIdx < lines.length ? Math.max(urlIdx + 1, nextJobUrlIdx - 1) : Math.min(lines.length, urlIdx + 4);
      sliceEnd = Math.min(maxAfter, urlIdx + 4);
    }

    const contextSlice = lines.slice(sliceStart, sliceEnd);
    const contextText = contextSlice.join('\n');

    let title = '';
    let companyName = '';
    let location = '';
    let salaryInfo = '';
    let experienceRequired = '';
    let workMode = detectWorkMode(contextText);

    for (const rawLine of contextSlice) {
      if (/^https?:\/\//i.test(rawLine)) continue;
      if (/^(view job|apply now|see all jobs|save job|unsubscribe|manage alerts|sent via|help)$/i.test(rawLine)) continue;
      if (/^(from|to|cc|bcc|date|sent|subject|reply-to|mailed-by|signed-by):/i.test(rawLine)) continue;
      if (/^(your job alert for|recommended jobs for you|jobs matching your profile|\d+\+?\s+new\s+.*jobs?\s+in\b)/i.test(rawLine)) {
        continue;
      }
      if (/^(title|role|position|job title):/i.test(rawLine)) {
        title = rawLine.replace(/^(title|role|position|job title):/i, '').trim();
        continue;
      }
      if (/^(company|employer|organization):/i.test(rawLine)) {
        companyName = rawLine.replace(/^(company|employer|organization):/i, '').trim();
        continue;
      }
      if (/^(location|city):/i.test(rawLine)) {
        const locVal = rawLine.replace(/^(location|city):/i, '').trim();
        location = locVal;
        if (workMode === 'Not specified') workMode = detectWorkMode(locVal);
        continue;
      }
      if (/^(salary|ctc|compensation|package):/i.test(rawLine)) {
        salaryInfo = rawLine.replace(/^(salary|ctc|compensation|package):/i, '').trim();
        continue;
      }
      if (/^(experience|exp):/i.test(rawLine)) {
        experienceRequired = rawLine.replace(/^(experience|exp):/i, '').trim();
        continue;
      }
      if (/^(work\s*mode|mode):/i.test(rawLine)) {
        workMode = detectWorkMode(rawLine.replace(/^(work\s*mode|mode):/i, '').trim());
        continue;
      }

      if (rawLine.includes('·') || rawLine.includes('|')) {
        const parts = rawLine.split(/[·|]/).map((p) => p.trim()).filter(Boolean);
        for (const p of parts) {
          if (!experienceRequired && /\b\d{1,2}\s*(?:-|to|–)\s*\d{1,2}\s*(?:yrs?|years?)\b|\b\d{1,2}\+\s*(?:yrs?|years?)/i.test(p)) {
            experienceRequired = p;
          } else if (!salaryInfo && /(₹|inr|lpa|lacs?|lakhs?|usd|\$|not disclosed)/i.test(p)) {
            salaryInfo = p;
          } else if (!location && /\b(india|pune|mumbai|bengaluru|bangalore|delhi|ncr|noida|gurgaon|gurugram|hyderabad|chennai|kolkata|ahmedabad|remote|hybrid|onsite)\b/i.test(p)) {
            location = p.replace(/\s*\((remote|hybrid|on-?site)\)\s*/gi, '').trim() || p;
            if (workMode === 'Not specified') workMode = detectWorkMode(p);
          } else if (title && !companyName && p.length >= 2 && p.length <= 75) {
            companyName = p;
          }
        }
        continue;
      }

      if (!experienceRequired) {
        const expMatch = extractExperienceFromText(rawLine);
        if (expMatch && rawLine.length <= 45) {
          experienceRequired = expMatch;
          continue;
        }
      }
      if (!salaryInfo) {
        const salMatch = extractSalaryFromText(rawLine);
        if (salMatch && rawLine.length <= 50) {
          salaryInfo = salMatch;
          continue;
        }
      }

      if (!title && rawLine.length >= 4 && rawLine.length <= 100) {
        title = rawLine;
      } else if (title && !companyName && rawLine.length >= 2 && rawLine.length <= 80) {
        companyName = rawLine;
      } else if (title && companyName && !location && rawLine.length <= 80) {
        location = rawLine.replace(/\s*\((remote|hybrid|on-?site)\)\s*/gi, '').trim() || rawLine;
        if (workMode === 'Not specified') workMode = detectWorkMode(rawLine);
      }
    }

    if (!experienceRequired) experienceRequired = extractExperienceFromText(contextText);
    if (!salaryInfo) salaryInfo = extractSalaryFromText(contextText);


    let perUrlHostname = '';
    try {
      const parsedJobUrl = new URL(jobUrl);
      if (parsedJobUrl.protocol === 'https:' || parsedJobUrl.protocol === 'http:') {
        perUrlHostname = normalizeHostname(parsedJobUrl.hostname);
      }
    } catch {
      // Invalid URLs use the detected email platform.
    }

    const rowSourceName =
      perUrlHostname === 'linkedin.com' || perUrlHostname.endsWith('.linkedin.com')
        ? 'LinkedIn Job Alert'
        : perUrlHostname === 'naukri.com' || perUrlHostname.endsWith('.naukri.com')
          ? 'Naukri.com Job Alert'
          : detectedPlatform;

    const { category, priority } = classifySourceCategory(rowSourceName, jobUrl, 'email_alert_webhook');

    if (!title) {
      parseErrors.push(`Vacancy #${i + 1} (${jobUrl}) lacked a clear title line; assigned fallback label.`);
      title = 'Design Vacancy from Alert Email';
    }

    if (!companyName) {
      companyName = 'Company not specified in alert';
    }


    candidates.push({
      externalId: jobUrl,
      companyName,
      title,
      jobUrl,
      location,
      workMode,
      salaryInfo,
      experienceRequired,
      postedAt: new Date().toISOString(),
      expiresAt: '',
      descriptionText: contextText || text.slice(0, 4000),
      sourceName: rowSourceName,
      sourceCategory: category,
      sourcePriority: priority,
      sourceId: null,
    });
  }

  return { candidates, parseErrors, detectedPlatform };
}

export async function autoPrepareApplicationDraftForJob(
  jobId: number,
  options: { notifyWhatsApp?: boolean; actor?: 'system' | 'owner' | 'webhook' | 'scheduler' } = {},
): Promise<{
  applicationId: number;
  prepError?: string;
  whatsappStatus?: string;
}> {
  await ensureInitialized();
  const jobRows = await db.select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
  const row = jobRows[0];
  if (!row) {
    throw new Error('Job record not found for application preparation.');
  }
  const profile = await getProfile();
  const settingsRows = await db.select().from(integrationSettings).where(eq(integrationSettings.id, 1)).limit(1);
  const settings = settingsRows[0];
  const notifyThreshold = Number(settings?.minMatchScoreNotify ?? DEFAULT_HIGH_MATCH_THRESHOLD);
  const now = new Date().toISOString();

  const fallbackResume = row.recommendedResume || profile.resume_versions[0]?.name || 'ATS Plain-Text Standard Resume';
  let recommendedResume = fallbackResume;
  let resumeRationale = row.aiRationale || '';
  let coverLetter = '';
  let screeningAnswers: Array<{ question: string; answer: string }> = [];
  let preparedFields = buildVerifiedApplicationFields(profile, recommendedResume);
  let missingInfo = detectBaselineMissingInfo(profile, {
    title: row.title,
    companyName: row.companyName,
    location: row.location || '',
    workMode: row.workMode || '',
    salaryInfo: row.salaryInfo || '',
    experienceRequired: row.experienceRequired || '',
    sourceName: row.sourceName,
    descriptionText: row.descriptionText || '',
  });
  let prepError: string | undefined;

  if (isGeminiConfigured()) {
    try {
      const prep = await prepareApplicationWithGemini(
        {
          title: row.title,
          companyName: row.companyName,
          location: row.location || '',
          workMode: row.workMode || '',
          salaryInfo: row.salaryInfo || '',
          experienceRequired: row.experienceRequired || '',
          sourceName: row.sourceName,
          descriptionText: row.descriptionText || '',
        },
        profile,
        [],
      );
      recommendedResume = prep.recommendedResume;
      resumeRationale = prep.resumeRationale;
      coverLetter = prep.coverLetter;
      screeningAnswers = prep.screeningAnswers;
      preparedFields = prep.preparedFields;
      missingInfo = prep.missingInfo;
    } catch (err) {
      prepError = err instanceof Error ? err.message : 'Auto-preparation via Gemini failed';
    }
  } else {
    prepError = 'GEMINI_API_KEY not configured; verified application fields prepared without AI cover letter.';
  }

  let applicationId = 0;
  let shouldNotify = false;

  await db.transaction(async (tx) => {
    const existingApps = await tx.select().from(applications).where(eq(applications.jobId, jobId)).limit(1);
    const existingApp = existingApps[0];
    if (!existingApp) {
      const [inserted] = await tx
        .insert(applications)
        .values({
          jobId,
          companyName: row.companyName,
          jobTitle: row.title,
          jobUrl: row.jobUrl,
          jobSource: row.sourceName,
          matchScore: row.matchScore ?? null,
          resumeVersion: recommendedResume,
          recommendedRationale: resumeRationale,
          coverLetter,
          screeningQaJson: JSON.stringify(screeningAnswers),
          preparedFieldsJson: JSON.stringify(preparedFields),
          missingInfoJson: JSON.stringify(missingInfo),
          status: 'Awaiting Approval',
          notes: prepError ? `Auto-prep note: ${prepError}` : '',
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: applications.id });
      applicationId = inserted.id;
      shouldNotify = true;
    } else {
      applicationId = existingApp.id;
      const keepUserCover = (existingApp.coverLetter || '').trim();
      await tx
        .update(applications)
        .set({
          matchScore: row.matchScore ?? null,
          resumeVersion: existingApp.resumeVersion || recommendedResume,
          recommendedRationale: resumeRationale || existingApp.recommendedRationale || '',
          coverLetter: keepUserCover || coverLetter,
          screeningQaJson: keepUserCover ? existingApp.screeningQaJson || '[]' : JSON.stringify(screeningAnswers),
          preparedFieldsJson: JSON.stringify(preparedFields),
          missingInfoJson: JSON.stringify(missingInfo),
          updatedAt: now,
        })
        .where(eq(applications.id, applicationId));
    }
  });

  await recordAuditLog({
    eventType: 'auto_prep_ready',
    jobId,
    applicationId,
    actor: options.actor || 'system',
    summary: `Prepared approval-only application package for ${row.title} at ${row.companyName} (${row.matchScore ?? '--'}%).`,
    details: {
      recommendedResume,
      missingInfoCount: missingInfo.length,
      prepError: prepError || null,
    },
  });

  let whatsappStatus: string | undefined;
  const matchScore = row.matchScore ?? null;
  const isRelevant = row.isRelevant === null || row.isRelevant === undefined ? true : Number(row.isRelevant) === 1;
  if (options.notifyWhatsApp && shouldNotify && isRelevant && matchScore !== null && matchScore >= notifyThreshold) {
    const reviewUrl = buildPrivateApprovalUrl(jobId);
    const wa = await sendWhatsAppNotification({
      jobId,
      eventType: 'awaiting_approval',
      templateName: settings?.whatsappTemplateApproval || 'prarts_job_approval_needed',
      bodyParams: [row.companyName, row.title, `${matchScore}%`, reviewUrl],
      messagePreview: `PRARTS High-Match Ready (${matchScore}%): ${row.title} at ${row.companyName}. Review & approve in Pending Approvals: ${reviewUrl}`,
    });
    whatsappStatus = wa.status;
  }

  return { applicationId, prepError, whatsappStatus };
}

export async function storeCandidateAndMatch(
  candidate: DiscoveredCandidate,
  options: { runAiMatch: boolean; actor?: 'system' | 'owner' | 'webhook' | 'scheduler'; notifyWhatsApp?: boolean } = {
    runAiMatch: true,
    actor: 'system',
    notifyWhatsApp: true,
  },
): Promise<{
  outcome: 'inserted' | 'duplicate' | 'expired';
  jobId?: number;
  title: string;
  companyName: string;
  sourceName: string;
  sourceCategory: SourceCategory;
  regionBucket: RegionBucket;
  matchScore?: number | null;
  isRelevant?: boolean | null;
  status?: string;
  autoPrepared?: boolean;
  whatsappStatus?: string;
  aiError?: string;
}> {
  await ensureInitialized();
  const { category: sourceCategory, priority: sourcePriority } = candidate.sourceCategory
    ? { category: candidate.sourceCategory, priority: candidate.sourcePriority ?? 5 }
    : classifySourceCategory(candidate.sourceName, candidate.jobUrl);

  const initialRegionBucket = classifyRegionBucket(
    candidate.location,
    candidate.workMode,
    candidate.descriptionText,
  );

  if (isJobExpired(candidate.expiresAt, candidate.descriptionText)) {
    return {
      outcome: 'expired',
      title: candidate.title,
      companyName: candidate.companyName,
      sourceName: candidate.sourceName,
      sourceCategory,
      regionBucket: initialRegionBucket,
    };
  }

  const canonicalUrl = normalizeJobUrl(candidate.jobUrl);
  const dedupeKey = buildDedupeKey(candidate.companyName, candidate.title, canonicalUrl);

  const now = new Date().toISOString();
  let insertedJobId: number | null = null;
  let existingJobId: number | null = null;

  await db.transaction(async (tx) => {
    const existing = await tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(or(eq(jobs.dedupeKey, dedupeKey), eq(jobs.jobUrl, canonicalUrl)))
      .limit(1);

    if (existing[0]) {
      existingJobId = existing[0].id;
      return;
    }

    const inserted = await tx
      .insert(jobs)
      .values({
        dedupeKey,
        externalId: candidate.externalId || canonicalUrl,
        sourceId: candidate.sourceId ?? null,
        sourceName: candidate.sourceName,
        sourceCategory,
        sourcePriority,
        companyName: candidate.companyName.trim(),
        title: candidate.title.trim(),
        jobUrl: canonicalUrl,
        location: candidate.location.trim(),
        workMode: candidate.workMode.trim() || 'Not specified',
        salaryInfo: candidate.salaryInfo.trim(),
        experienceRequired: candidate.experienceRequired.trim(),
        regionBucket: initialRegionBucket,
        postedAt: candidate.postedAt || now,
        expiresAt: candidate.expiresAt || '',
        isExpired: 0,
        descriptionText: candidate.descriptionText.slice(0, 20000),
        status: 'New',
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: jobs.dedupeKey })
      .returning({ id: jobs.id });

    if (inserted[0]) {
      insertedJobId = inserted[0].id;
    } else {
      const conflictRow = await tx
        .select({ id: jobs.id })
        .from(jobs)
        .where(eq(jobs.dedupeKey, dedupeKey))
        .limit(1);
      existingJobId = conflictRow[0]?.id ?? null;
    }
  });

  if (existingJobId && !insertedJobId) {
    return {
      outcome: 'duplicate',
      jobId: existingJobId,
      title: candidate.title,
      companyName: candidate.companyName,
      sourceName: candidate.sourceName,
      sourceCategory,
      regionBucket: initialRegionBucket,
    };
  }

  const jobId = insertedJobId!;

  if (!options.runAiMatch || !isGeminiConfigured()) {
    return {
      outcome: 'inserted',
      jobId,
      title: candidate.title,
      companyName: candidate.companyName,
      sourceName: candidate.sourceName,
      sourceCategory,
      regionBucket: initialRegionBucket,
      matchScore: null,
      isRelevant: null,
      status: 'New',
      aiError: !isGeminiConfigured() ? 'GEMINI_API_KEY not configured yet; saved as Unscored (New).' : undefined,
    };
  }

  try {
    const profile = await getProfile();
    const settingsRows = await db.select().from(integrationSettings).where(eq(integrationSettings.id, 1)).limit(1);
    const highMatchThreshold = Number(settingsRows[0]?.minMatchScoreNotify ?? DEFAULT_HIGH_MATCH_THRESHOLD);

    const analysis = await analyzeJobWithGemini(
      {
        title: candidate.title,
        companyName: candidate.companyName,
        location: candidate.location,
        workMode: candidate.workMode,
        salaryInfo: candidate.salaryInfo,
        experienceRequired: candidate.experienceRequired,
        sourceName: candidate.sourceName,
        descriptionText: candidate.descriptionText,
      },
      profile,
    );

    const isHighMatch = analysis.isRelevant && analysis.matchScore >= highMatchThreshold;
    const nextStatus = isHighMatch ? 'Awaiting Approval' : 'Matched';

    await db
      .update(jobs)
      .set({
        matchScore: analysis.matchScore,
        isRelevant: analysis.isRelevant ? 1 : 0,
        regionBucket: analysis.regionBucket,
        experienceRequired: analysis.experienceRequired,
        matchingSkillsJson: JSON.stringify(analysis.matchingSkills),
        missingSkillsJson: JSON.stringify(analysis.missingOrPreferredSkills),
        experienceSuitability: analysis.experienceSuitability,
        responsibilitiesJson: JSON.stringify(analysis.responsibilities),
        location: analysis.location,
        workMode: analysis.workMode,
        salaryInfo: analysis.salaryInfo,
        recommendedResume: analysis.recommendedResume,
        aiRationale: analysis.rationale,
        aiModel: AI_MODEL_NAME,
        status: nextStatus,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(jobs.id, jobId));

    await recordAuditLog({
      eventType: 'ai_match',
      jobId,
      actor: options.actor || 'system',
      summary: `AI scored "${candidate.title}" at ${candidate.companyName}: ${analysis.matchScore}% (${analysis.regionBucket}, relevant=${analysis.isRelevant}).`,
      details: { sourceName: candidate.sourceName, nextStatus, highMatchThreshold },
    });

    let autoPrepared = false;
    let whatsappStatus: string | undefined;
    let aiError: string | undefined;

    if (isHighMatch) {
      const prepOutcome = await autoPrepareApplicationDraftForJob(jobId, {
        notifyWhatsApp: options.notifyWhatsApp !== false,
        actor: options.actor || 'system',
      });
      autoPrepared = true;
      whatsappStatus = prepOutcome.whatsappStatus;
      aiError = prepOutcome.prepError;
    }

    return {
      outcome: 'inserted',
      jobId,
      title: candidate.title,
      companyName: candidate.companyName,
      sourceName: candidate.sourceName,
      sourceCategory,
      regionBucket: analysis.regionBucket,
      matchScore: analysis.matchScore,
      isRelevant: analysis.isRelevant,
      status: nextStatus,
      autoPrepared,
      whatsappStatus,
      aiError,
    };
  } catch (err) {
    return {
      outcome: 'inserted',
      jobId,
      title: candidate.title,
      companyName: candidate.companyName,
      sourceName: candidate.sourceName,
      sourceCategory,
      regionBucket: initialRegionBucket,
      matchScore: null,
      isRelevant: null,
      status: 'New',
      aiError: err instanceof Error ? err.message : 'AI analysis failed',
    };
  }
}
