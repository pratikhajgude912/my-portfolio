import { randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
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
  auditLogs,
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
  structuredLocation?: string;
  remoteEligibleLocations?: string[];
  structuredRemote?: boolean | null;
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

const NON_VISUAL_DESIGN_EXCLUSION_PATTERN =
  /\b(?:asic|vlsi|rtl|fpga|pcb|cad|cam|cae|rf|analog|mixed[- ]?signal|physical\s+design|circuit|silicon|semiconductor|chip|hardware|mechanical|structural|civil|piping|electrical|hvac|tooling|mold|interior|fashion|textile|apparel|jewelry|jewellery|footwear|automotive|instructional\s+design(?:er)?|learning\s+design(?:er)?|curriculum\s+design(?:er)?|network\s+design(?:er)?|database\s+design(?:er)?|api\s+design(?:er)?|compiler|design\s+verification|design\s+engineer(?:ing)?|ui\s+engineer(?:ing)?|ux\s+engineer(?:ing)?|designated|designation)\b/i;

const DESIGN_TITLE_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:graphic|graphics)\s+(?:design(?:er|ing)?|artist|lead|team\s+lead|manager|head|director|specialist|intern)\b/i,
  /\bcreative\s+(?:design(?:er)?|director|lead|team\s+lead|head|manager|illustrator|specialist)\b/i,
  /\bassociate\s+creative\s+director\b/i,
  /\bvisual\s+(?:design(?:er)?|communication(?:\s+designer)?|artist|lead|specialist)\b/i,
  /\b(?:visual\s+)?communication\s+designer\b/i,
  /\bbrand\s+(?:identity\s+)?designer\b/i,
  /\bbrand\s+design\s+(?:lead|team\s+lead|manager|head|director)\b/i,
  /\b(?:manager|lead|team\s+lead|head|director)\s*[-–—:]?\s*branding\b/i,
  /\bbranding\s+(?:designer|lead|manager|specialist)\b/i,
  /\b(?:marketing|packaging|social\s+media|motion(?:\s+graphics?)?|digital|editorial|publication)\s+designer\b/i,
  /\bpresentation\s+(?:designer|specialist|lead|manager)\b/i,
  /\bpowerpoint\s+(?:designer|specialist|expert|lead)\b/i,
  /\b(?:ui\s*\/\s*ux|ux\s*\/\s*ui)(?:\s+(?:designer|design|lead|manager|head))?\b/i,
  /\b(?:ui|ux)\s+(?:and|&)\s+(?:ux|ui)\s+(?:designer|design|lead|manager|head)\b/i,
  /\b(?:ui|ux)\s+(?:designer|design|lead|head|manager|director|architect)\b/i,
  /\bproduct\s+design(?:er)?\b/i,
  /\b(?:head|director|vp|vice\s+president)\s+(?:of\s+)?(?:product\s+|visual\s+|graphic\s+|graphics\s+|brand\s+|creative\s+|presentation\s+|ui\s*\/\s*ux\s+|ux\s+)?design\b/i,
  /\b(?:head|director)\s+of\s+(?:creative|branding|visual|graphics)\b/i,
  /\bdesign\s+(?:lead|team\s+lead|manager|director|head)\b/i,
  /\b(?:graphics|creative|visual|brand)\s+(?:team\s+lead|head)\b/i,
  /\billustrator\b/i,
  /\bart\s+director\b/i,
  /^(?:senior|sr\.?|lead|principal|staff|associate|junior|assistant)?\s*designer(?:\s*[-–—(].*)?$/i,
];

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function isRelevantDesignTitle(title: string, extraKeywords?: string[]): boolean {
  const cleaned = (title || '').trim();
  if (!cleaned) return false;
  if (NON_VISUAL_DESIGN_EXCLUSION_PATTERN.test(cleaned)) return false;

  if (extraKeywords && extraKeywords.length > 0) {
    return extraKeywords.some((rawKw) => {
      const kw = (rawKw || '').trim().toLowerCase();
      if (!kw) return false;
      if (kw === 'design') {
        return /\bdesign(?:er|s)?\b/i.test(cleaned);
      }
      const boundaryRe = new RegExp(`(?:^|[^a-z0-9])${escapeRegexLiteral(kw)}(?:$|[^a-z0-9])`, 'i');
      return boundaryRe.test(cleaned);
    });
  }

  return DESIGN_TITLE_PATTERNS.some((re) => re.test(cleaned));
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

const INDIA_LOCATION_PATTERN =
  /\b(india|pan[- ]?india|bharat|andhra pradesh|arunachal pradesh|assam|bihar|chhattisgarh|chattisgarh|goa|gujarat|haryana|himachal pradesh|jharkhand|karnataka|kerala|madhya pradesh|maharashtra|manipur|meghalaya|mizoram|nagaland|odisha|orissa|punjab|rajasthan|sikkim|tamil nadu|telangana|tripura|uttar pradesh|uttarakhand|west bengal|andaman and nicobar|chandigarh|dadra and nagar haveli|daman and diu|delhi|new delhi|delhi ncr|jammu and kashmir|jammu & kashmir|ladakh|lakshadweep|puducherry|pondicherry|pune|mumbai|navi mumbai|thane|bengaluru|bangalore|gurgaon|gurugram|noida|greater noida|ghaziabad|faridabad|hyderabad|secunderabad|chennai|kolkata|ahmedabad|gandhinagar|surat|vadodara|rajkot|solapur|nagpur|nashik|aurangabad|kochi|cochin|trivandrum|thiruvananthapuram|jaipur|udaipur|jodhpur|indore|bhopal|mohali|panchkula|ludhiana|coimbatore|madurai|mysuru|mysore|mangaluru|mangalore|visakhapatnam|vizag|vijayawada|bhubaneswar|patna|lucknow|kanpur|varanasi|dehradun|guwahati|srinagar|jammu|leh|ranchi|raipur|shimla)\b/i;

const INDIA_EXCLUSION_PATTERN =
  /\b(not in india|outside india|excluding india|except india|no india|india excluded|cannot hire(?: candidates)? in india|unable to hire in india|not eligible in india|not open to (?:applicants|candidates) in india|no remote in india|not available in india)\b/i;

const OVERSEAS_LOCATION_PATTERN =
  /\b(usa|u\.s\.a\.?|u\.s\.|united states|us only|usa only|united kingdom|uk only|uk|england|scotland|wales|london|manchester|ireland|dublin|canada|toronto|vancouver|montreal|ottawa|germany|deutschland|berlin|munich|münchen|hamburg|frankfurt|cologne|stuttgart|france|paris|lyon|netherlands|amsterdam|rotterdam|spain|madrid|barcelona|italy|milan|rome|poland|warsaw|krakow|portugal|lisbon|porto|sweden|stockholm|norway|oslo|denmark|copenhagen|finland|helsinki|switzerland|zurich|geneva|austria|vienna|belgium|brussels|czechia|prague|romania|bucharest|hungary|budapest|greece|athens|turkey|istanbul|australia|sydney|melbourne|brisbane|perth|new zealand|auckland|singapore|malaysia|kuala lumpur|indonesia|jakarta|thailand|bangkok|vietnam|philippines|manila|japan|tokyo|osaka|south korea|seoul|china|beijing|shanghai|shenzhen|hong kong|taiwan|taipei|uae|united arab emirates|dubai|abu dhabi|saudi arabia|riyadh|qatar|doha|israel|tel aviv|brazil|sao paulo|mexico|mexico city|argentina|buenos aires|colombia|bogota|chile|santiago|south africa|cape town|nigeria|egypt|cairo|europe|eu only|eea|emea|americas|latam|north america|south america|new york|nyc|san francisco|bay area|los angeles|seattle|austin|chicago|boston|denver|atlanta|miami|california|texas|florida|massachusetts|washington|illinois|new jersey|colorado)\b/i;

const OVERSEAS_ISO_SUFFIX_PATTERN =
  /(?:^|,\s*)(?:US|USA|UK|GB|DE|FR|CA|AU|SG|NL|IE|ES|IT|PL|PT|SE|CH|AT|BE|JP|KR|CN|HK|TW|AE|BR|MX|NZ|EU)\s*$/;

const GENERIC_REMOTE_LABEL_PATTERN =
  /^(?:remote|anywhere|worldwide|global|international|work from anywhere|wfh|fully remote|100% remote|apac|asia|all regions|remote\s*[-–—/]\s*(?:worldwide|anywhere|global|international))$/i;

const EXPLICIT_INDIA_REMOTE_TEXT_PATTERN =
  /\b(remote\s*(?:-|–|—|\(|:|in|from)?\s*india|india\s*(?:-|–|—|\(|:)?\s*remote|open to (?:applicants|candidates|talent)?\s*(?:based |residing |located )?in india|accept(?:s|ing)? (?:applicants|candidates) (?:based |residing |located )?in india|(?:applicants|candidates) (?:must be )?(?:based |residing |located )in india|residents? of india|residing in india|must reside in india|work from anywhere in india|anywhere in india|pan[- ]?india remote|eligible (?:to work )?(?:from|in) india|remote work (?:from|in) india|available to candidates (?:based |residing )?in india)\b/i;

function isIndiaLocationToken(value: string, allowIsoCountryCode = false): boolean {
  const trimmed = (value || '').trim();
  if (!trimmed || INDIA_EXCLUSION_PATTERN.test(trimmed)) return false;
  if (INDIA_LOCATION_PATTERN.test(trimmed)) return true;
  if (allowIsoCountryCode && !OVERSEAS_LOCATION_PATTERN.test(trimmed)) {
    return /^(?:IN|IND)$/i.test(trimmed);
  }
  return false;
}

function isOverseasLocationToken(value: string): boolean {
  const trimmed = (value || '').trim();
  if (!trimmed) return false;
  return OVERSEAS_LOCATION_PATTERN.test(trimmed) || OVERSEAS_ISO_SUFFIX_PATTERN.test(trimmed);
}

function hasPureIndiaSegment(value: string, allowIsoCountryCode = false): boolean {
  const segments = (value || '')
    .split(/[;/|]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return segments.some((seg) => isIndiaLocationToken(seg, allowIsoCountryCode) && !isOverseasLocationToken(seg));
}

export interface LocationEvaluationInput {
  location?: string;
  workMode?: string;
  descriptionText?: string;
  structuredLocation?: string;
  remoteEligibleLocations?: string[];
  structuredRemote?: boolean | null;
  title?: string;
}

export interface LocationEvaluationResult {
  eligible: boolean;
  regionBucket: RegionBucket;
  reason: string;
}

function cleanLocationValue(val: string | undefined): string {
  const trimmed = (val || '').trim();
  if (/^(?:not specified|unspecified|n\/a|na|none|-)$/i.test(trimmed)) return '';
  return trimmed;
}

export function evaluateIndiaJobLocation(input: LocationEvaluationInput): LocationEvaluationResult {
  const rawLocation = cleanLocationValue(input.location);
  const structuredLoc =
    input.structuredLocation !== undefined ? cleanLocationValue(input.structuredLocation) : rawLocation;
  const modeLower = (input.workMode || '').toLowerCase();
  const desc = (input.descriptionText || '').trim();
  const title = (input.title || '').trim();
  const eligibleList = (input.remoteEligibleLocations || []).map((v) => cleanLocationValue(v)).filter(Boolean);

  if (INDIA_EXCLUSION_PATTERN.test(structuredLoc) || INDIA_EXCLUSION_PATTERN.test(desc)) {
    return {
      eligible: false,
      regionBucket: 'Outside India / Restricted',
      reason: 'Posting explicitly excludes India.',
    };
  }

  const isExplicitHybridOrOnsite =
    modeLower.includes('hybrid') ||
    modeLower.includes('on-site') ||
    modeLower.includes('onsite') ||
    /\b(hybrid|on-?site|in-?office)\b/i.test(structuredLoc);

  const isRemote =
    input.structuredRemote === true ||
    (!isExplicitHybridOrOnsite &&
      (modeLower.includes('remote') ||
        /\b(remote|work from home|wfh)\b/i.test(structuredLoc) ||
        /\bremote\b/i.test(rawLocation) ||
        /\b(fully remote|100% remote)\b/i.test(desc)));

  // 1. Check structured eligible location / office / applicantLocationRequirements arrays first
  if (eligibleList.length > 0) {
    const hasIndiaInList = eligibleList.some((entry) => hasPureIndiaSegment(entry, true));
    if (hasIndiaInList && (isRemote || !structuredLoc || hasPureIndiaSegment(structuredLoc, true))) {
      return {
        eligible: true,
        regionBucket: 'India',
        reason: isRemote
          ? 'Remote role with structured India eligibility.'
          : 'Structured job location is in India.',
      };
    }
    const allOverseas = eligibleList.every((entry) => isOverseasLocationToken(entry));
    if (allOverseas) {
      return {
        eligible: false,
        regionBucket: 'Outside India / Restricted',
        reason: 'Structured eligible locations are outside India.',
      };
    }
  }

  // 2. Check structured primary location string
  if (structuredLoc) {
    if (hasPureIndiaSegment(structuredLoc, false)) {
      return {
        eligible: true,
        regionBucket: 'India',
        reason: isRemote ? 'Remote role available in India.' : 'Job location is physically in India.',
      };
    }

    // Specific non-India city/country/region in structured location (e.g. "Berlin", "USA Only", "London, UK")
    if (isOverseasLocationToken(structuredLoc)) {
      return {
        eligible: false,
        regionBucket: 'Outside India / Restricted',
        reason: `Structured location "${structuredLoc}" is outside India.`,
      };
    }

    // Generic international remote / unqualified remote label (e.g. "Worldwide", "Anywhere", "Remote")
    if (isRemote || GENERIC_REMOTE_LABEL_PATTERN.test(structuredLoc)) {
      if (EXPLICIT_INDIA_REMOTE_TEXT_PATTERN.test(desc) || EXPLICIT_INDIA_REMOTE_TEXT_PATTERN.test(title)) {
        return {
          eligible: true,
          regionBucket: 'India',
          reason: 'Remote role explicitly states availability for India residents.',
        };
      }
      return {
        eligible: false,
        regionBucket: 'Outside India / Restricted',
        reason: 'International/generic remote role does not explicitly accept India-based candidates.',
      };
    }

    // Unrecognized non-India location on non-remote job -> exclude safely
    return {
      eligible: false,
      regionBucket: 'Outside India / Restricted',
      reason: `Location "${structuredLoc}" is not recognized as India.`,
    };
  }

  // 3. No structured location provided: only allow if remote explicitly states India-resident availability
  if (isRemote) {
    if (EXPLICIT_INDIA_REMOTE_TEXT_PATTERN.test(desc) || EXPLICIT_INDIA_REMOTE_TEXT_PATTERN.test(title)) {
      return {
        eligible: true,
        regionBucket: 'India',
        reason: 'Remote role explicitly confirms availability in India.',
      };
    }
    return {
      eligible: false,
      regionBucket: 'Outside India / Restricted',
      reason: 'Remote role lacks explicit confirmation of India residency eligibility.',
    };
  }

  // Conservatively reject non-remote jobs with missing or ambiguous location metadata
  return {
    eligible: false,
    regionBucket: OVERSEAS_LOCATION_PATTERN.test(`${title}\n${desc}`) ? 'Outside India / Restricted' : 'Unclassified',
    reason: 'Missing or ambiguous job location metadata; verified India location required.',
  };
}

export function classifyRegionBucket(location: string, workMode: string, descriptionText: string): RegionBucket {
  return evaluateIndiaJobLocation({ location, workMode, descriptionText }).regionBucket;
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

    const xmlLocation = stripHtmlToText(
      extractXmlTag(item, 'location') ||
        extractXmlTag(item, 'job:location') ||
        extractXmlTag(item, 'country') ||
        extractXmlTag(item, 'region') ||
        '',
    );
    const workMode = detectWorkMode(`${rawTitle} ${xmlLocation} ${desc}`);
    const locEval = evaluateIndiaJobLocation({
      location: xmlLocation,
      workMode,
      descriptionText: desc,
      structuredLocation: xmlLocation,
      structuredRemote: workMode === 'Remote',
      title,
    });
    if (!locEval.eligible) continue;

    const { category, priority } = classifySourceCategory(sourceName, link, 'rss_atom');
    results.push({
      externalId: guid,
      companyName,
      title,
      jobUrl: link,
      location: xmlLocation,
      workMode,
      salaryInfo: '',
      experienceRequired: extractExperienceFromText(desc),
      postedAt: pubDate,
      expiresAt: '',
      descriptionText: desc,
      sourceName,
      sourceCategory: category,
      sourcePriority: priority,
      sourceId,
      structuredLocation: xmlLocation,
      structuredRemote: workMode === 'Remote',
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
            const locList = Array.isArray(jobLoc) ? jobLoc : jobLoc ? [jobLoc] : [];
            const structuredLocations: string[] = [];
            for (const locObj of locList) {
              const addr = (locObj?.['address'] as Record<string, unknown> | undefined) || {};
              const countryRaw = addr['addressCountry'];
              const countryName =
                typeof countryRaw === 'object' && countryRaw !== null
                  ? String((countryRaw as Record<string, unknown>)['name'] || '')
                  : String(countryRaw || '');
              const formatted = [addr['addressLocality'], addr['addressRegion'], countryName]
                .map((v) => String(v || '').trim())
                .filter(Boolean)
                .join(', ');
              if (formatted) structuredLocations.push(formatted);
              if (countryName.trim()) structuredLocations.push(countryName.trim());
            }

            const appLocReq = node['applicantLocationRequirements'] as
              | Record<string, unknown>
              | Array<Record<string, unknown>>
              | string
              | undefined;
            const appReqItems = Array.isArray(appLocReq) ? appLocReq : appLocReq ? [appLocReq] : [];
            const remoteEligibleLocations: string[] = [];
            for (const reqItem of appReqItems) {
              if (typeof reqItem === 'string') {
                if (reqItem.trim()) remoteEligibleLocations.push(reqItem.trim());
              } else if (reqItem && typeof reqItem === 'object') {
                const nameVal = String((reqItem as Record<string, unknown>)['name'] || '').trim();
                if (nameVal) remoteEligibleLocations.push(nameVal);
              }
            }

            const location = structuredLocations[0] || (remoteEligibleLocations.length > 0 ? `Remote (${remoteEligibleLocations.join(', ')})` : '');
            const isTelecommute = String(node['jobLocationType'] || '').toUpperCase() === 'TELECOMMUTE';
            const salaryObj = node['baseSalary'] as Record<string, unknown> | undefined;
            const salaryVal = salaryObj?.['value'] as Record<string, unknown> | undefined;
            const salaryInfo = salaryVal
              ? [salaryObj?.['currency'], salaryVal['minValue'] || salaryVal['value'], salaryVal['maxValue'] ? `- ${salaryVal['maxValue']}` : '', salaryVal['unitText']]
                  .filter(Boolean)
                  .join(' ')
              : '';
            const { category, priority } = classifySourceCategory(sourceName, url, 'career_page_feed');
            const eligiblePool = [...remoteEligibleLocations, ...structuredLocations];
            return {
              externalId: String(node['identifier'] || url),
              companyName,
              title,
              jobUrl: url,
              location: location || (isTelecommute ? 'Remote' : ''),
              workMode: isTelecommute ? 'Remote' : detectWorkMode(desc),
              salaryInfo,
              experienceRequired: extractExperienceFromText(desc),
              postedAt: String(node['datePosted'] || ''),
              expiresAt: String(node['validThrough'] || ''),
              descriptionText: desc,
              sourceName,
              sourceCategory: category,
              sourcePriority: priority,
              sourceId: null,
              structuredLocation: location || (isTelecommute ? 'Remote' : ''),
              remoteEligibleLocations: eligiblePool.length > 0 ? eligiblePool : undefined,
              structuredRemote: isTelecommute,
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
        const reqLoc = String(j['candidate_required_location'] || '').trim();
        const remoteEligibleLocations = reqLoc
          ? reqLoc.split(/[,;/|]+/).map((s) => s.trim()).filter(Boolean)
          : [];
        const locEval = evaluateIndiaJobLocation({
          location: reqLoc || 'Remote',
          workMode: 'Remote',
          descriptionText: desc,
          structuredLocation: reqLoc || 'Remote',
          remoteEligibleLocations,
          structuredRemote: true,
          title,
        });
        if (!locEval.eligible) continue;

        candidates.push({
          externalId: String(j['id'] || jobUrl),
          companyName: String(j['company_name'] || 'Unknown'),
          title,
          jobUrl,
          location: reqLoc || 'Remote (India)',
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
          structuredLocation: reqLoc || 'Remote',
          remoteEligibleLocations,
          structuredRemote: true,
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
        const locStr = String(j['location'] || '').trim();
        const desc = stripHtmlToText(String(j['description'] || ''));
        const workMode = remote ? 'Remote' : detectWorkMode(`${locStr} ${desc}`);
        const locEval = evaluateIndiaJobLocation({
          location: locStr,
          workMode,
          descriptionText: desc,
          structuredLocation: locStr,
          structuredRemote: remote,
          title,
        });
        if (!locEval.eligible) continue;

        const jobUrl = String(j['url'] || '');
        candidates.push({
          externalId: String(j['slug'] || jobUrl),
          companyName: String(j['company_name'] || 'Unknown'),
          title,
          jobUrl,
          location: locStr,
          workMode,
          salaryInfo: '',
          experienceRequired: extractExperienceFromText(desc),
          postedAt: j['created_at'] ? new Date(Number(j['created_at']) * 1000).toISOString() : '',
          expiresAt: '',
          descriptionText: desc,
          sourceName,
          sourceCategory: 'Public Feeds',
          sourcePriority: 4,
          sourceId,
          structuredLocation: locStr,
          structuredRemote: remote,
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
        const loc = String((j['location'] as Record<string, unknown> | undefined)?.['name'] || '').trim();
        const officesRaw = Array.isArray(j['offices']) ? (j['offices'] as Array<Record<string, unknown>>) : [];
        const officeLocations = officesRaw
          .flatMap((o) => [String(o?.['location'] || '').trim(), String(o?.['name'] || '').trim()])
          .filter(Boolean);
        const desc = stripHtmlToText(String(j['content'] || ''));
        const workMode = detectWorkMode(`${loc} ${desc}`);
        const locEval = evaluateIndiaJobLocation({
          location: loc,
          workMode,
          descriptionText: desc,
          structuredLocation: loc,
          remoteEligibleLocations: officeLocations,
          structuredRemote: workMode === 'Remote',
          title,
        });
        if (!locEval.eligible) continue;

        const jobUrl = String(j['absolute_url'] || '');
        const companyName =
          String(config['companyName'] || '').trim() ||
          sourceName.replace(/\s*greenhouse.*$/i, '').trim() ||
          sourceName;
        candidates.push({
          externalId: String(j['id'] || jobUrl),
          companyName,
          title,
          jobUrl,
          location: loc,
          workMode,
          salaryInfo: extractSalaryFromText(desc),
          experienceRequired: extractExperienceFromText(desc),
          postedAt: String(j['updated_at'] || ''),
          expiresAt: '',
          descriptionText: desc,
          sourceName,
          sourceCategory: 'Company Careers',
          sourcePriority: 3,
          sourceId,
          structuredLocation: loc,
          remoteEligibleLocations: officeLocations.length > 0 ? officeLocations : undefined,
          structuredRemote: workMode === 'Remote',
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
        const locStr = String(cats['location'] || '').trim();
        const allLocs = Array.isArray(cats['allLocations'])
          ? (cats['allLocations'] as unknown[]).map((v) => String(v || '').trim()).filter(Boolean)
          : [];
        const desc = stripHtmlToText(String(j['descriptionPlain'] || j['description'] || ''));
        const rawWorkplaceType = String(j['workplaceType'] || '').trim();
        const workMode = rawWorkplaceType || detectWorkMode(`${locStr} ${desc}`);
        const isStructuredRemote = rawWorkplaceType.toLowerCase() === 'remote' || workMode === 'Remote';
        const locEval = evaluateIndiaJobLocation({
          location: locStr,
          workMode,
          descriptionText: desc,
          structuredLocation: locStr,
          remoteEligibleLocations: allLocs,
          structuredRemote: isStructuredRemote,
          title,
        });
        if (!locEval.eligible) continue;

        const jobUrl = String(j['hostedUrl'] || j['applyUrl'] || '');
        const companyName =
          String(config['companyName'] || '').trim() ||
          sourceName.replace(/\s*lever.*$/i, '').trim() ||
          sourceName;
        candidates.push({
          externalId: String(j['id'] || jobUrl),
          companyName,
          title,
          jobUrl,
          location: locStr,
          workMode,
          salaryInfo: extractSalaryFromText(desc),
          experienceRequired: extractExperienceFromText(desc),
          postedAt: j['createdAt'] ? new Date(Number(j['createdAt'])).toISOString() : '',
          expiresAt: '',
          descriptionText: desc,
          sourceName,
          sourceCategory: 'Company Careers',
          sourcePriority: 3,
          sourceId,
          structuredLocation: locStr,
          remoteEligibleLocations: allLocs.length > 0 ? allLocs : undefined,
          structuredRemote: isStructuredRemote,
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
        const locEval = evaluateIndiaJobLocation({
          location: extracted.location,
          workMode: extracted.workMode,
          descriptionText: extracted.descriptionText,
          structuredLocation: extracted.structuredLocation,
          remoteEligibleLocations: extracted.remoteEligibleLocations,
          structuredRemote: extracted.structuredRemote,
          title: extracted.title,
        });
        if (!locEval.eligible) {
          return { candidates: [] };
        }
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
  /(unsubscribe|preferences|manage[-_]alerts|email[-_]settings|privacy|user-agreement|footer|feedback|\.(png|jpg|jpeg|gif|svg|css|js)$)/i;

const TRACKING_REDIRECT_PARAM_NAMES = ['url', 'target', 'redirect', 'dest', 'destination', 'u'];

function isDomainOrSubdomainHost(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

export function unwrapTrackingJobUrl(rawUrl: string): string {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return rawUrl;
  }

  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    return rawUrl;
  }

  const hostname = normalizeHostname(parsedUrl.hostname);
  const pathname = parsedUrl.pathname.toLowerCase();
  const isKnownPlatform =
    isDomainOrSubdomainHost(hostname, 'linkedin.com') || isDomainOrSubdomainHost(hostname, 'naukri.com');

  if (!isKnownPlatform) {
    return rawUrl;
  }

  const looksLikeRedirectPath =
    pathname.startsWith('/redir') ||
    pathname.startsWith('/e/v2') ||
    pathname.includes('/click') ||
    pathname.includes('/track') ||
    pathname.includes('/ctrk');

  for (const paramName of TRACKING_REDIRECT_PARAM_NAMES) {
    const candidate = parsedUrl.searchParams.get(paramName);
    if (!candidate) continue;
    const trimmed = candidate.trim();
    if (!/^https?:\/\//i.test(trimmed) && !looksLikeRedirectPath) continue;
    try {
      const targetUrl = new URL(trimmed);
      if (targetUrl.protocol !== 'https:' && targetUrl.protocol !== 'http:') continue;
      const targetHost = normalizeHostname(targetUrl.hostname);
      if (
        isDomainOrSubdomainHost(targetHost, 'linkedin.com') ||
        isDomainOrSubdomainHost(targetHost, 'naukri.com')
      ) {
        return targetUrl.toString();
      }
    } catch {
      // Keep original URL if redirect target cannot be parsed.
    }
  }

  return rawUrl;
}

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

  // Check noise patterns only on pathname so tracking parameters (?trk=eml-...footer...) never reject real job links.
  if (NOISE_URL_PATTERN.test(pathname)) return false;

  const isDomainOrSubdomain = (domain: string) => isDomainOrSubdomainHost(hostname, domain);

  if (isDomainOrSubdomain('linkedin.com')) {
    return (
      pathname.startsWith('/jobs/view') ||
      pathname.startsWith('/comm/jobs/view') ||
      pathname.startsWith('/jobs/collections') ||
      pathname.startsWith('/comm/jobs/collections')
    );
  }

  if (isDomainOrSubdomain('naukri.com')) {
    return (
      pathname.startsWith('/job-listings') ||
      pathname.startsWith('/jd/') ||
      pathname.startsWith('/job-detail') ||
      pathname.startsWith('/job-details')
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
  let normalized = String(rawInput || '')
    .replace(/&amp;/gi, '&')
    .replace(/&#38;/gi, '&');
  normalized = normalized.replace(
    /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (_m, href, label) => {
      const cleanLabel = stripHtmlToText(String(label || '')).replace(/\s+/g, ' ').trim();
      const cleanHref = String(href || '').replace(/&amp;/gi, '&').replace(/&#38;/gi, '&').trim();
      return `\n${cleanLabel ? `${cleanLabel}\n` : ''}${cleanHref}\n`;
    },
  );
  return stripHtmlToText(normalized);
}

const EMAIL_CTA_OR_CHROME_PATTERN =
  /^(?:view job|apply now|apply on company website|apply|complete your application|finish your application|finish applying|see all jobs|view all jobs|save job|saved|your saved job|job you saved|unsubscribe|manage alerts|manage your alerts|sent via|help|learn more|show more|view more jobs|view similar jobs)$/i;

const EMAIL_DIGEST_OR_REMINDER_BANNER_PATTERN =
  /^(?:your job alert for\b|recommended jobs for you\b|jobs matching your profile\b|top job picks for you\b|jobs you might be interested in\b|jobs recommended for you\b|you saved this job\b|don't miss out\b|still interested\??\b|application deadline\b|only \d+ days? left\b|closing soon\b|saved on\b|apply before\b|\d+\+?\s+new\s+.*jobs?\s+in\b)/i;

const EMAIL_UI_NOISE_LINE_PATTERN =
  /^(?:promoted|sponsored|easy apply|actively recruiting|fast responder|you'?re a top applicant|top applicant|be an early applicant|early applicant|featured|just posted|urgent|hot job|be among the first \d+ applicants?|(?:re)?posted\s+\d+\s+(?:minute|hour|day|week|month)s?\s+ago|\d+\s+(?:minute|hour|day|week|month)s?\s+ago|\d+\+?\s+applicants?|full[- ]?time|part[- ]?time|contract|internship|permanent|temporary|\d+(?:\.\d+)?\s*(?:★|⭐|stars?)?(?:\s*\(\s*\d+\+?\s*reviews?\s*\))?|\(\s*\d+\+?\s*reviews?\s*\)|\d+\+?\s*reviews?)$/i;

const EMAIL_EMPLOYMENT_TYPE_TOKEN_PATTERN =
  /^(?:full[- ]?time|part[- ]?time|contract|temporary|internship|permanent|freelance)$/i;

function cleanEmailInlineNoise(line: string): string {
  let cleaned = (line || '').trim();
  if (!cleaned) return '';

  // Remove inline rating/review clutter (e.g., "Razorpay 4.3 ★ (520 Reviews)" -> "Razorpay")
  cleaned = cleaned
    .replace(/\s*\(\s*\d+\+?\s*reviews?\s*\)\s*/gi, ' ')
    .replace(/\s+\d+(?:\.\d+)?\s*(?:★|⭐|stars?\b)/gi, ' ')
    .replace(/[★⭐]+/g, ' ')
    .replace(/\b\d+\+?\s*reviews?\b/gi, ' ');

  // Remove inline job-board badges (Promoted, Easy Apply, Actively recruiting, applicants count)
  cleaned = cleaned
    .replace(
      /(?:^|\s*[·|•\-–—]\s*|\s*\(\s*)(?:promoted|sponsored|easy apply|actively recruiting|fast responder|top applicant|early applicant|be an early applicant|be among the first \d+ applicants?|\d+\+?\s+applicants?)(?:\s*\))?(?=$|\s*[·|•\-–—])/gi,
      ' ',
    )
    .replace(/\s*\((?:promoted|easy apply|actively recruiting)\)\s*/gi, ' ');

  // Collapse stray leading/trailing separators created by badge stripping
  cleaned = cleaned
    .replace(/\s{2,}/g, ' ')
    .replace(/^[·|•\s]+|[·|•\s]+$/g, '')
    .trim();

  return cleaned;
}

function parseSavedReminderPhrase(line: string): { title?: string; companyName?: string; matchedBanner: boolean } {
  const trimmed = (line || '').trim();
  if (/^apply before\b/i.test(trimmed) && !/[:\-–—]/.test(trimmed)) {
    return { matchedBanner: true };
  }
  const prefixMatch = trimmed.match(
    /^(?:reminder:\s*)?(?:your saved job|complete your application(?:\s+for)?|finish your application(?:\s+for)?|you saved(?:\s+the job)?|apply before\s+[^:\-–—]+)(?:[:\-–—]\s*|\s+)(.*)$/i,
  );
  if (!prefixMatch) {
    return { matchedBanner: false };
  }
  const rest = cleanEmailInlineNoise((prefixMatch[1] || '').trim());
  if (!rest) {
    return { matchedBanner: true };
  }
  const atMatch = rest.match(/^(.{3,95}?)\s+at\s+(.{2,75})$/i);
  if (atMatch) {
    return {
      matchedBanner: true,
      title: atMatch[1].trim(),
      companyName: atMatch[2].trim(),
    };
  }
  if (!/^(?:for|on|before\b|today\b|soon\b|now\b|this job\b)/i.test(rest)) {
    return { matchedBanner: true, title: rest };
  }
  return { matchedBanner: true };
}

function isLocationOrWorkModeToken(token: string): boolean {
  const trimmed = (token || '').trim();
  if (!trimmed) return false;
  return (
    isIndiaLocationToken(trimmed) ||
    isOverseasLocationToken(trimmed) ||
    GENERIC_REMOTE_LABEL_PATTERN.test(trimmed) ||
    /\b(remote|hybrid|on-?site)\b/i.test(trimmed)
  );
}

function sanitizeCardContextLines(slice: string[]): string {
  return slice
    .filter((line) => {
      const cleaned = cleanEmailInlineNoise(line);
      if (!cleaned) return false;
      if (/^https?:\/\//i.test(cleaned)) return false;
      if (EMAIL_CTA_OR_CHROME_PATTERN.test(cleaned)) return false;
      if (EMAIL_UI_NOISE_LINE_PATTERN.test(cleaned)) return false;
      if (EMAIL_DIGEST_OR_REMINDER_BANNER_PATTERN.test(cleaned)) return false;
      if (/^(?:from|to|cc|bcc|date|sent|subject|reply-to|mailed-by|signed-by):/i.test(cleaned)) return false;
      return true;
    })
    .map((line) => cleanEmailInlineNoise(line))
    .filter(Boolean)
    .join('\n');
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
      subjectLower.includes('naukri')
    ) {
      detectedPlatform = 'Naukri.com Job Alert';
    } else if (
      senderDomain === 'linkedin.com' ||
      senderDomain.endsWith('.linkedin.com') ||
      subjectLower.includes('linkedin')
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
  const canonicalToRawForms = new Map<string, Set<string>>();

  for (const candidateUrl of rawUrlMatches) {
    const unwrappedUrl = unwrapTrackingJobUrl(candidateUrl);
    try {
      const parsed = new URL(unwrappedUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        parseErrors.push(`Skipped unsupported URL scheme: ${candidateUrl.slice(0, 80)}`);
        continue;
      }
      if (isGenuineJobUrl(unwrappedUrl)) {
        const canonical = normalizeJobUrl(unwrappedUrl);
        validJobUrls.push(canonical);
        let formSet = canonicalToRawForms.get(canonical);
        if (!formSet) {
          formSet = new Set<string>();
          canonicalToRawForms.set(canonical, formSet);
        }
        for (const form of [
          candidateUrl,
          candidateUrl.split('?')[0],
          unwrappedUrl,
          unwrappedUrl.split('?')[0],
          canonical,
          canonical.split('?')[0],
        ]) {
          if (form) formSet.add(form);
        }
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

  let searchFromLine = 0;
  const urlIndices = uniqueUrls.map((u) => {
    const forms = [...(canonicalToRawForms.get(u) || new Set([u, u.split('?')[0]]))];
    let idx = lines.findIndex((l, lineNo) => lineNo >= searchFromLine && forms.some((f) => l.includes(f)));
    if (idx < 0) {
      idx = lines.findIndex((l) => forms.some((f) => l.includes(f)));
    }
    if (idx >= 0) {
      searchFromLine = idx + 1;
    }
    return idx;
  });

  const candidates: DiscoveredCandidate[] = [];
  let prevConsumedEnd = 0;

  for (let i = 0; i < uniqueUrls.length; i++) {
    const jobUrl = uniqueUrls[i];
    const urlIdx = urlIndices[i];
    const prevJobUrlIdx = i > 0 ? urlIndices[i - 1] : -1;
    const nextJobUrlIdx =
      i + 1 < urlIndices.length && urlIndices[i + 1] > urlIdx ? urlIndices[i + 1] : lines.length;

    const sliceStart =
      urlIdx >= 0
        ? Math.max(prevConsumedEnd, prevJobUrlIdx >= 0 ? prevJobUrlIdx + 1 : 0, urlIdx - 8)
        : 0;
    const beforeLines =
      urlIdx >= 0 ? lines.slice(sliceStart, urlIdx).filter((l) => !/^https?:\/\//i.test(l)) : [];
    const meaningfulBeforeCount = beforeLines.filter((l) => {
      const cleaned = cleanEmailInlineNoise(l);
      return (
        Boolean(cleaned) &&
        !EMAIL_CTA_OR_CHROME_PATTERN.test(cleaned) &&
        !EMAIL_UI_NOISE_LINE_PATTERN.test(cleaned) &&
        !EMAIL_DIGEST_OR_REMINDER_BANNER_PATTERN.test(cleaned)
      );
    }).length;

    let sliceEnd = urlIdx >= 0 ? urlIdx + 1 : Math.min(lines.length, 8);
    if (urlIdx >= 0 && meaningfulBeforeCount <= 2) {
      const maxAfter =
        nextJobUrlIdx < lines.length
          ? Math.max(urlIdx + 1, nextJobUrlIdx - 1)
          : Math.min(lines.length, urlIdx + 6);
      sliceEnd = Math.min(maxAfter, urlIdx + 6);
    }
    if (urlIdx >= 0) {
      prevConsumedEnd = Math.max(prevConsumedEnd, sliceEnd);
    }

    const contextSlice = lines.slice(sliceStart, sliceEnd);
    const cleanedCardText = sanitizeCardContextLines(contextSlice);

    let title = '';
    let companyName = '';
    let location = '';
    let salaryInfo = '';
    let experienceRequired = '';
    let workMode = detectWorkMode(cleanedCardText);

    for (const rawLine of contextSlice) {
      if (/^https?:\/\//i.test(rawLine)) continue;
      if (/^(from|to|cc|bcc|date|sent|subject|reply-to|mailed-by|signed-by):/i.test(rawLine)) continue;

      const reminderParsed = parseSavedReminderPhrase(rawLine);
      if (reminderParsed.matchedBanner) {
        if (reminderParsed.title && !title) title = reminderParsed.title;
        if (reminderParsed.companyName && !companyName) companyName = reminderParsed.companyName;
        continue;
      }

      if (EMAIL_DIGEST_OR_REMINDER_BANNER_PATTERN.test(rawLine)) continue;
      if (EMAIL_CTA_OR_CHROME_PATTERN.test(rawLine)) continue;

      // Skip Naukri / LinkedIn Keyskills clutter before extracting title/company/location
      if (/^(?:key\s*skills?|skills?|top skills?)\s*:/i.test(rawLine)) continue;

      const line = cleanEmailInlineNoise(rawLine);
      if (!line) continue;
      if (EMAIL_CTA_OR_CHROME_PATTERN.test(line)) continue;
      if (EMAIL_UI_NOISE_LINE_PATTERN.test(line)) continue;
      if (EMAIL_DIGEST_OR_REMINDER_BANNER_PATTERN.test(line)) continue;

      if (/^(title|role|position|job title):/i.test(line)) {
        title = cleanEmailInlineNoise(line.replace(/^(title|role|position|job title):/i, '').trim());
        continue;
      }
      if (/^(company|employer|organization):/i.test(line)) {
        companyName = cleanEmailInlineNoise(line.replace(/^(company|employer|organization):/i, '').trim());
        continue;
      }
      if (/^(location|city):/i.test(line)) {
        const locVal = cleanEmailInlineNoise(line.replace(/^(location|city):/i, '').trim());
        location = locVal.replace(/\s*\((remote|hybrid|on-?site)\)\s*/gi, '').trim() || locVal;
        if (workMode === 'Not specified') workMode = detectWorkMode(locVal);
        continue;
      }
      if (/^(salary|ctc|compensation|package):/i.test(line)) {
        salaryInfo = line.replace(/^(salary|ctc|compensation|package):/i, '').trim();
        continue;
      }
      if (/^(experience|exp):/i.test(line)) {
        experienceRequired = line.replace(/^(experience|exp):/i, '').trim();
        continue;
      }
      if (/^(work\s*mode|mode):/i.test(line)) {
        workMode = detectWorkMode(line.replace(/^(work\s*mode|mode):/i, '').trim());
        continue;
      }

      if (line.includes('·') || line.includes('|') || line.includes('•')) {
        const parts = line
          .split(/[·|•]/)
          .map((p) => cleanEmailInlineNoise(p))
          .filter(Boolean);
        for (const p of parts) {
          if (EMAIL_UI_NOISE_LINE_PATTERN.test(p) || EMAIL_EMPLOYMENT_TYPE_TOKEN_PATTERN.test(p)) {
            continue;
          }
          if (
            !experienceRequired &&
            /\b\d{1,2}\s*(?:-|to|–)\s*\d{1,2}\s*(?:yrs?|years?)\b|\b\d{1,2}\+\s*(?:yrs?|years?)/i.test(p)
          ) {
            experienceRequired = p;
          } else if (!salaryInfo && /(₹|inr|lpa|lacs?|lakhs?|usd|\$|not disclosed)/i.test(p)) {
            salaryInfo = p;
          } else if (!location && isLocationOrWorkModeToken(p)) {
            location = p.replace(/\s*\((remote|hybrid|on-?site)\)\s*/gi, '').trim() || p;
            if (workMode === 'Not specified') workMode = detectWorkMode(p);
          } else if (!title && p.length >= 4 && p.length <= 100 && !isLocationOrWorkModeToken(p)) {
            title = p;
          } else if (title && !companyName && p.length >= 2 && p.length <= 75 && !isLocationOrWorkModeToken(p)) {
            companyName = p;
          } else if (!location && p.length <= 80) {
            location = p.replace(/\s*\((remote|hybrid|on-?site)\)\s*/gi, '').trim() || p;
            if (workMode === 'Not specified') workMode = detectWorkMode(p);
          }
        }
        continue;
      }

      if (!experienceRequired) {
        const expMatch = extractExperienceFromText(line);
        if (expMatch && line.length <= 45) {
          experienceRequired = expMatch;
          continue;
        }
      }
      if (!salaryInfo) {
        const salMatch = extractSalaryFromText(line);
        if (salMatch && line.length <= 50) {
          salaryInfo = salMatch;
          continue;
        }
      }

      if (!title && line.length >= 4 && line.length <= 100 && !isLocationOrWorkModeToken(line)) {
        title = line;
      } else if (title && !companyName && line.length >= 2 && line.length <= 80 && !isLocationOrWorkModeToken(line)) {
        companyName = line;
      } else if (!location && line.length <= 80 && (isLocationOrWorkModeToken(line) || (title && companyName))) {
        location = line.replace(/\s*\((remote|hybrid|on-?site)\)\s*/gi, '').trim() || line;
        if (workMode === 'Not specified') workMode = detectWorkMode(line);
      }
    }

    // For single-job emails (e.g. LinkedIn saved-job reminders), fill title/company from subject if absent in body
    if (uniqueUrls.length === 1 && emailMeta?.subject && (!title || !companyName)) {
      const subjectParsed = parseSavedReminderPhrase(emailMeta.subject);
      if (subjectParsed.title && !title) title = subjectParsed.title;
      if (subjectParsed.companyName && !companyName) companyName = subjectParsed.companyName;
    }

    if (!experienceRequired) experienceRequired = extractExperienceFromText(cleanedCardText);
    if (!salaryInfo) salaryInfo = extractSalaryFromText(cleanedCardText);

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
      descriptionText: cleanedCardText,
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
  options: {
    notifyWhatsApp?: boolean;
    actor?: 'system' | 'owner' | 'webhook' | 'scheduler';
    aiBudget?: GeminiCallBudget;
    prepareAppFn?: typeof prepareApplicationWithGemini;
    isGeminiReady?: () => boolean;
    ensureInitFn?: () => Promise<void>;
    getProfileFn?: typeof getProfile;
    recordAuditFn?: typeof recordAuditLog;
  } = {},
): Promise<{
  applicationId: number;
  prepError?: string;
  whatsappStatus?: string;
  geminiCallsUsed: number;
}> {
  await (options.ensureInitFn ?? ensureInitialized)();
  const jobRows = await db.select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
  const row = jobRows[0];
  if (!row) {
    throw new Error('Job record not found for application preparation.');
  }
  const profile = await (options.getProfileFn ?? getProfile)();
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
  let geminiCallsUsed = 0;

  const geminiReady = (options.isGeminiReady ?? isGeminiConfigured)();
  if (geminiReady) {
    if (options.aiBudget && !canUseGeminiCall(options.aiBudget)) {
      prepError = options.aiBudget.quotaExhausted
        ? 'Gemini quota/key cooldown active; verified application fields prepared without AI cover letter.'
        : `Batch Gemini budget (${options.aiBudget.maxCalls} calls) reached; verified application fields prepared without AI cover letter.`;
    } else {
      if (options.aiBudget) {
        consumeGeminiCall(options.aiBudget);
      }
      geminiCallsUsed += 1;
      const prepareFn = options.prepareAppFn ?? prepareApplicationWithGemini;
      try {
        const prep = await prepareFn(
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
        const errMsg = sanitizeAiErrorMessage(
          err instanceof Error ? err.message : 'Auto-preparation via Gemini failed',
        );
        prepError = errMsg;
        if (options.aiBudget && isGeminiQuotaOrKeyError(errMsg)) {
          options.aiBudget.quotaExhausted = true;
          options.aiBudget.quotaErrorMessage = errMsg;
        }
      }
    }
  } else {
    prepError = 'JOB_ASSISTANT_GEMINI_KEY not configured; verified application fields prepared without AI cover letter.';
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

  await (options.recordAuditFn ?? recordAuditLog)({
    eventType: 'auto_prep_ready',
    jobId,
    applicationId,
    actor: options.actor || 'system',
    summary: `Prepared approval-only application package for ${row.title} at ${row.companyName} (${row.matchScore ?? '--'}%).`,
    details: {
      recommendedResume,
      missingInfoCount: missingInfo.length,
      prepError: prepError || null,
      geminiCallsUsed,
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

  return { applicationId, prepError, whatsappStatus, geminiCallsUsed };
}

export interface EligibleBacklogJob {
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
  regionBucket: string;
  expiresAt: string;
  isExpired: number;
  status: string;
  matchScore: number | null;
  createdAt: string;
}

export function isValidJobUrlSyntax(rawUrl: string): boolean {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function isBacklogJobEligibleForAiScoring(row: {
  status: string;
  matchScore: number | null;
  regionBucket: string;
  isExpired: number;
  expiresAt: string;
  jobUrl: string;
  title: string;
  companyName: string;
  location: string;
  workMode: string;
  descriptionText: string;
}): { eligible: boolean; reason?: string } {
  if (row.status !== 'New') {
    return { eligible: false, reason: `Status is "${row.status}", expected "New".` };
  }
  if (row.matchScore !== null && row.matchScore !== undefined) {
    return { eligible: false, reason: 'Job already has a match score.' };
  }
  if (row.regionBucket !== 'India') {
    return { eligible: false, reason: `Region bucket "${row.regionBucket}" is not India.` };
  }
  if (Number(row.isExpired) !== 0 || isJobExpired(row.expiresAt, row.descriptionText)) {
    return { eligible: false, reason: 'Job is expired.' };
  }
  if (!isValidJobUrlSyntax(row.jobUrl)) {
    return { eligible: false, reason: 'Job URL is missing or invalid.' };
  }
  if (!(row.title || '').trim() || !(row.companyName || '').trim()) {
    return { eligible: false, reason: 'Required job title or company name is missing.' };
  }
  if (!(row.descriptionText || '').trim() && !(row.location || '').trim()) {
    return { eligible: false, reason: 'Job location and description are both missing.' };
  }

  const workModeLower = (row.workMode || '').toLowerCase();
  const remoteEligibleLocations =
    workModeLower.includes('remote') && (row.location || '').trim()
      ? row.location
          .split(/[,;/|]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;

  const locEval = evaluateIndiaJobLocation({
    location: row.location,
    workMode: row.workMode,
    descriptionText: row.descriptionText,
    structuredLocation: row.location,
    remoteEligibleLocations,
    structuredRemote: workModeLower.includes('remote') ? true : undefined,
    title: row.title,
  });

  if (!locEval.eligible || locEval.regionBucket !== 'India') {
    return { eligible: false, reason: locEval.reason };
  }

  return { eligible: true };
}

export async function scoreSavedJobWithGemini(
  job: {
    id: number;
    title: string;
    companyName: string;
    location: string;
    workMode: string;
    salaryInfo: string;
    experienceRequired: string;
    sourceName: string;
    descriptionText: string;
    initialRegionBucket: RegionBucket;
  },
  options: {
    actor?: 'system' | 'owner' | 'webhook' | 'scheduler';
    notifyWhatsApp?: boolean;
    auditPrefix?: string;
    requireUnscoredNew?: boolean;
    aiBudget?: GeminiCallBudget;
    analyzeJobFn?: typeof analyzeJobWithGemini;
    prepareAppFn?: typeof prepareApplicationWithGemini;
    isGeminiReady?: () => boolean;
    ensureInitFn?: () => Promise<void>;
    getProfileFn?: typeof getProfile;
    recordAuditFn?: typeof recordAuditLog;
  } = {},
): Promise<{
  scored: boolean;
  regionBucket: RegionBucket;
  matchScore: number | null;
  isRelevant: boolean | null;
  status: string;
  autoPrepared?: boolean;
  whatsappStatus?: string;
  aiError?: string;
  geminiCallsUsed: number;
}> {
  const geminiReady = (options.isGeminiReady ?? isGeminiConfigured)();
  if (!geminiReady) {
    return {
      scored: false,
      regionBucket: job.initialRegionBucket,
      matchScore: null,
      isRelevant: null,
      status: 'New',
      geminiCallsUsed: 0,
      aiError: 'JOB_ASSISTANT_GEMINI_KEY not configured yet; saved as Unscored (New).',
    };
  }

  if (options.aiBudget && !canUseGeminiCall(options.aiBudget)) {
    return {
      scored: false,
      regionBucket: job.initialRegionBucket,
      matchScore: null,
      isRelevant: null,
      status: 'New',
      geminiCallsUsed: 0,
      aiError: options.aiBudget.quotaExhausted
        ? options.aiBudget.quotaErrorMessage || 'Gemini quota cooldown active; saved as New.'
        : `Batch Gemini budget (${options.aiBudget.maxCalls} calls) reached; saved as New.`,
    };
  }

  let geminiCallsUsed = 0;

  try {
    const profile = await (options.getProfileFn ?? getProfile)();
    const settingsRows = await db.select().from(integrationSettings).where(eq(integrationSettings.id, 1)).limit(1);
    const highMatchThreshold = Number(settingsRows[0]?.minMatchScoreNotify ?? DEFAULT_HIGH_MATCH_THRESHOLD);

    if (options.aiBudget) {
      consumeGeminiCall(options.aiBudget);
    }
    geminiCallsUsed += 1;

    const analyzeFn = options.analyzeJobFn ?? analyzeJobWithGemini;
    const analysis = await analyzeFn(
      {
        title: job.title,
        companyName: job.companyName,
        location: job.location,
        workMode: job.workMode,
        salaryInfo: job.salaryInfo,
        experienceRequired: job.experienceRequired,
        sourceName: job.sourceName,
        descriptionText: job.descriptionText,
      },
      profile,
    );

    const isHighMatch = analysis.isRelevant && analysis.matchScore >= highMatchThreshold;
    const nextStatus = isHighMatch ? 'Awaiting Approval' : 'Matched';
    const effectiveRegionBucket: RegionBucket = job.initialRegionBucket === 'India' ? 'India' : analysis.regionBucket;

    const updateCondition = options.requireUnscoredNew
      ? and(eq(jobs.id, job.id), eq(jobs.status, 'New'), isNull(jobs.matchScore))
      : eq(jobs.id, job.id);

    const updatedRows = await db
      .update(jobs)
      .set({
        matchScore: analysis.matchScore,
        isRelevant: analysis.isRelevant ? 1 : 0,
        regionBucket: effectiveRegionBucket,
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
      .where(updateCondition)
      .returning({ id: jobs.id });

    if (updatedRows.length === 0) {
      return {
        scored: false,
        regionBucket: job.initialRegionBucket,
        matchScore: null,
        isRelevant: null,
        status: 'New',
        geminiCallsUsed,
      };
    }

    await (options.recordAuditFn ?? recordAuditLog)({
      eventType: 'ai_match',
      jobId: job.id,
      actor: options.actor || 'system',
      summary: `${options.auditPrefix || 'AI scored'} "${job.title}" at ${job.companyName}: ${analysis.matchScore}% (${analysis.regionBucket}, relevant=${analysis.isRelevant}).`,
      details: { sourceName: job.sourceName, nextStatus, highMatchThreshold },
    });

    let autoPrepared = false;
    let whatsappStatus: string | undefined;
    let aiError: string | undefined;

    if (isHighMatch) {
      const prepOutcome = await autoPrepareApplicationDraftForJob(job.id, {
        notifyWhatsApp: options.notifyWhatsApp !== false,
        actor: options.actor || 'system',
        aiBudget: options.aiBudget,
        prepareAppFn: options.prepareAppFn,
        isGeminiReady: options.isGeminiReady,
        ensureInitFn: options.ensureInitFn,
        getProfileFn: options.getProfileFn,
        recordAuditFn: options.recordAuditFn,
      });
      autoPrepared = true;
      whatsappStatus = prepOutcome.whatsappStatus;
      aiError = prepOutcome.prepError;
      geminiCallsUsed += prepOutcome.geminiCallsUsed;
    }

    return {
      scored: true,
      regionBucket: analysis.regionBucket,
      matchScore: analysis.matchScore,
      isRelevant: analysis.isRelevant,
      status: nextStatus,
      autoPrepared,
      whatsappStatus,
      aiError,
      geminiCallsUsed,
    };
  } catch (err) {
    const errMsg = sanitizeAiErrorMessage(err instanceof Error ? err.message : 'AI analysis failed');
    if (options.aiBudget && isGeminiQuotaOrKeyError(errMsg)) {
      options.aiBudget.quotaExhausted = true;
      options.aiBudget.quotaErrorMessage = errMsg;
    }
    return {
      scored: false,
      regionBucket: job.initialRegionBucket,
      matchScore: null,
      isRelevant: null,
      status: 'New',
      aiError: errMsg,
      geminiCallsUsed,
    };
  }
}

export async function storeCandidateAndMatch(
  candidate: DiscoveredCandidate,
  options: {
    runAiMatch: boolean;
    actor?: 'system' | 'owner' | 'webhook' | 'scheduler';
    notifyWhatsApp?: boolean;
    aiBudget?: GeminiCallBudget;
    analyzeJobFn?: typeof analyzeJobWithGemini;
    prepareAppFn?: typeof prepareApplicationWithGemini;
    isGeminiReady?: () => boolean;
  } = {
    runAiMatch: true,
    actor: 'system',
    notifyWhatsApp: true,
  },
): Promise<{
  outcome: 'inserted' | 'duplicate' | 'expired' | 'location_excluded';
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
  locationReason?: string;
  geminiCallsUsed?: number;
}> {
  const { category: sourceCategory, priority: sourcePriority } = candidate.sourceCategory
    ? { category: candidate.sourceCategory, priority: candidate.sourcePriority ?? 5 }
    : classifySourceCategory(candidate.sourceName, candidate.jobUrl);

  const locationEvaluation = evaluateIndiaJobLocation({
    location: candidate.location,
    workMode: candidate.workMode,
    descriptionText: candidate.descriptionText,
    structuredLocation: candidate.structuredLocation,
    remoteEligibleLocations: candidate.remoteEligibleLocations,
    structuredRemote: candidate.structuredRemote,
    title: candidate.title,
  });
  const initialRegionBucket = locationEvaluation.regionBucket;

  if (!locationEvaluation.eligible) {
    return {
      outcome: 'location_excluded',
      title: candidate.title,
      companyName: candidate.companyName,
      sourceName: candidate.sourceName,
      sourceCategory,
      regionBucket: initialRegionBucket,
      locationReason: locationEvaluation.reason,
      geminiCallsUsed: 0,
    };
  }

  if (isJobExpired(candidate.expiresAt, candidate.descriptionText)) {
    return {
      outcome: 'expired',
      title: candidate.title,
      companyName: candidate.companyName,
      sourceName: candidate.sourceName,
      sourceCategory,
      regionBucket: initialRegionBucket,
      geminiCallsUsed: 0,
    };
  }

  await ensureInitialized();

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
      geminiCallsUsed: 0,
    };
  }

  const jobId = insertedJobId!;

  const geminiReady = (options.isGeminiReady ?? isGeminiConfigured)();
  if (!options.runAiMatch || !geminiReady || (options.aiBudget && !canUseGeminiCall(options.aiBudget))) {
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
      geminiCallsUsed: 0,
      aiError: !geminiReady
        ? 'JOB_ASSISTANT_GEMINI_KEY not configured yet; saved as Unscored (New).'
        : options.aiBudget?.quotaExhausted
          ? options.aiBudget.quotaErrorMessage || 'Gemini quota cooldown active; saved as New.'
          : options.aiBudget && options.aiBudget.usedCalls >= options.aiBudget.maxCalls
            ? `Batch Gemini budget (${options.aiBudget.maxCalls} calls) reached; saved as New.`
            : undefined,
    };
  }

  const scored = await scoreSavedJobWithGemini(
    {
      id: jobId,
      title: candidate.title,
      companyName: candidate.companyName,
      location: candidate.location,
      workMode: candidate.workMode,
      salaryInfo: candidate.salaryInfo,
      experienceRequired: candidate.experienceRequired,
      sourceName: candidate.sourceName,
      descriptionText: candidate.descriptionText,
      initialRegionBucket,
    },
    {
      actor: options.actor || 'system',
      notifyWhatsApp: options.notifyWhatsApp,
      auditPrefix: 'AI scored',
      requireUnscoredNew: true,
      aiBudget: options.aiBudget,
      analyzeJobFn: options.analyzeJobFn,
      prepareAppFn: options.prepareAppFn,
      isGeminiReady: options.isGeminiReady,
    },
  );

  return {
    outcome: 'inserted',
    jobId,
    title: candidate.title,
    companyName: candidate.companyName,
    sourceName: candidate.sourceName,
    sourceCategory,
    regionBucket: scored.regionBucket,
    matchScore: scored.matchScore,
    isRelevant: scored.isRelevant,
    status: scored.status,
    autoPrepared: scored.autoPrepared,
    whatsappStatus: scored.whatsappStatus,
    aiError: scored.aiError,
    geminiCallsUsed: scored.geminiCallsUsed,
  };
}

export const MAX_AI_SCORED_JOBS_PER_EMAIL_BATCH = 8;
export const MAX_GEMINI_CALLS_PER_EMAIL_BATCH = 8;
export const DEFAULT_GEMINI_COOLDOWN_MINUTES = 30;
export const GEMINI_COOLDOWN_SET_EVENT = 'gemini_cooldown_set';
export const GEMINI_COOLDOWN_CLEARED_EVENT = 'gemini_cooldown_cleared';

export interface GeminiCallBudget {
  maxCalls: number;
  usedCalls: number;
  quotaExhausted: boolean;
  cooldownTriggered: boolean;
  quotaErrorMessage: string;
}

export function createGeminiCallBudget(maxCalls = MAX_GEMINI_CALLS_PER_EMAIL_BATCH): GeminiCallBudget {
  return {
    maxCalls: Math.max(0, maxCalls),
    usedCalls: 0,
    quotaExhausted: false,
    cooldownTriggered: false,
    quotaErrorMessage: '',
  };
}

export function canUseGeminiCall(budget?: GeminiCallBudget): boolean {
  if (!budget) return true;
  return !budget.quotaExhausted && budget.usedCalls < budget.maxCalls;
}

export function consumeGeminiCall(budget?: GeminiCallBudget): boolean {
  if (!budget) return true;
  if (!canUseGeminiCall(budget)) return false;
  budget.usedCalls += 1;
  return true;
}

export function isGeminiQuotaOrKeyError(message: string | undefined): boolean {
  const msg = (message || '').trim();
  if (!msg) return false;
  return /\b(429|resource_exhausted|quota|rate[- ]?limit|too many requests|api[_ ]?key|permission_denied|unauthenticated|job_assistant_gemini_key)\b/i.test(
    msg,
  );
}

export function sanitizeAiErrorMessage(message: string | undefined): string {
  const raw = (message || '').trim();
  if (!raw) return '';
  return raw
    .replace(/AIza[0-9A-Za-z\-_]{10,}/g, '[REDACTED_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/(?:api[_-]?key|x-webhook-secret|authorization|token)\s*[:=]\s*[^\s,;]+/gi, '[REDACTED_CREDENTIAL]')
    .slice(0, 400);
}

export interface GeminiCooldownState {
  active: boolean;
  cooldownUntilIso: string;
  remainingSeconds: number;
  reason: string;
  latestEventId?: number;
  persisted?: boolean;
  skippedStaleReset?: boolean;
}

export const GEMINI_CONTROL_ADVISORY_LOCK_ID = 95609;
export const GEMINI_LEASE_ACQUIRED_EVENT = 'gemini_lease_acquired';
export const GEMINI_LEASE_RELEASED_EVENT = 'gemini_lease_released';
export const DEFAULT_GEMINI_LEASE_TTL_SECONDS = 120;

export interface GeminiExecutionLease {
  acquired: boolean;
  leaseId: string;
  holder: string;
  expiresAtIso: string;
  error?: string;
  release: () => Promise<void>;
}

type AuditLogTxLike = {
  execute: (query: ReturnType<typeof sql>) => Promise<unknown>;
  select: typeof db.select;
  insert: typeof db.insert;
};

export function computeGeminiCooldownMinutes(errorMessage: string): number {
  const msg = (errorMessage || '').toLowerCase();
  if (/\b(api[_ ]?key|permission_denied|unauthenticated|job_assistant_gemini_key)\b/.test(msg)) {
    return 60;
  }
  return DEFAULT_GEMINI_COOLDOWN_MINUTES;
}

export async function getActiveGeminiCooldown(): Promise<GeminiCooldownState> {
  await ensureInitialized();
  const rows = await db
    .select({
      id: auditLogs.id,
      eventType: auditLogs.eventType,
      detailsJson: auditLogs.detailsJson,
      summary: auditLogs.summary,
    })
    .from(auditLogs)
    .where(inArray(auditLogs.eventType, [GEMINI_COOLDOWN_SET_EVENT, GEMINI_COOLDOWN_CLEARED_EVENT]))
    .orderBy(desc(auditLogs.id))
    .limit(1);

  const latest = rows[0];
  if (!latest || latest.eventType === GEMINI_COOLDOWN_CLEARED_EVENT) {
    return {
      active: false,
      cooldownUntilIso: '',
      remainingSeconds: 0,
      reason: '',
      latestEventId: latest ? Number(latest.id) : 0,
    };
  }

  const details = safeJsonValue<{ cooldownUntilIso?: string; reason?: string }>(latest.detailsJson || '{}', {});
  const untilMs = Date.parse(details.cooldownUntilIso || '');
  const nowMs = Date.now();
  if (Number.isNaN(untilMs) || untilMs <= nowMs) {
    return {
      active: false,
      cooldownUntilIso: details.cooldownUntilIso || '',
      remainingSeconds: 0,
      reason: '',
      latestEventId: Number(latest.id),
    };
  }

  return {
    active: true,
    cooldownUntilIso: new Date(untilMs).toISOString(),
    remainingSeconds: Math.max(1, Math.ceil((untilMs - nowMs) / 1000)),
    reason: sanitizeAiErrorMessage(details.reason || latest.summary || 'Gemini quota/key cooldown active'),
    latestEventId: Number(latest.id),
  };
}

export async function recordGeminiQuotaCooldownInTransaction(
  tx: AuditLogTxLike,
  errorMessage: string,
  options: {
    actor?: 'system' | 'owner' | 'webhook' | 'scheduler';
    minutes?: number;
    expectedMaxEventId?: number;
    nowMs?: number;
  } = {},
): Promise<GeminiCooldownState> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(CAST(${GEMINI_CONTROL_ADVISORY_LOCK_ID} AS bigint))`);

  const sanitizedReason = sanitizeAiErrorMessage(errorMessage) || 'Gemini quota or key error';
  const nowMs = options.nowMs ?? Date.now();
  const minutes = Math.max(1, options.minutes ?? computeGeminiCooldownMinutes(sanitizedReason));
  const cooldownUntilIso = new Date(nowMs + minutes * 60 * 1000).toISOString();
  const nowIso = new Date(nowMs).toISOString();

  const latestRows = await tx
    .select({
      id: auditLogs.id,
      eventType: auditLogs.eventType,
    })
    .from(auditLogs)
    .where(inArray(auditLogs.eventType, [GEMINI_COOLDOWN_SET_EVENT, GEMINI_COOLDOWN_CLEARED_EVENT]))
    .orderBy(desc(auditLogs.id))
    .limit(1);

  const latest = latestRows[0];
  if (
    options.expectedMaxEventId !== undefined &&
    latest &&
    latest.eventType === GEMINI_COOLDOWN_CLEARED_EVENT &&
    Number(latest.id) > options.expectedMaxEventId
  ) {
    return {
      active: false,
      cooldownUntilIso: '',
      remainingSeconds: 0,
      reason: `${sanitizedReason} (Skipped setting cooldown because owner cleared cooldown after this request began.)`,
      latestEventId: Number(latest.id),
      persisted: false,
      skippedStaleReset: true,
    };
  }

  const inserted = await tx
    .insert(auditLogs)
    .values({
      eventType: GEMINI_COOLDOWN_SET_EVENT,
      jobId: null,
      applicationId: null,
      actor: options.actor || 'webhook',
      summary: `Paused Gemini scoring for ${minutes} min until ${cooldownUntilIso} due to quota/key error.`.slice(0, 500),
      detailsJson: JSON.stringify({
        cooldownUntilIso,
        cooldownMinutes: minutes,
        reason: sanitizedReason,
      }).slice(0, 4000),
      createdAt: nowIso,
    })
    .returning({ id: auditLogs.id });

  return {
    active: true,
    cooldownUntilIso,
    remainingSeconds: minutes * 60,
    reason: sanitizedReason,
    latestEventId: Number(inserted[0]?.id ?? 0),
    persisted: true,
  };
}

export async function recordGeminiQuotaCooldown(
  errorMessage: string,
  options: { actor?: 'system' | 'owner' | 'webhook' | 'scheduler'; minutes?: number; expectedMaxEventId?: number } = {},
): Promise<GeminiCooldownState> {
  const sanitizedReason = sanitizeAiErrorMessage(errorMessage) || 'Gemini quota or key error';
  try {
    await ensureInitialized();
    return await db.transaction(async (tx) =>
      recordGeminiQuotaCooldownInTransaction(tx as unknown as AuditLogTxLike, sanitizedReason, options),
    );
  } catch (err) {
    console.error('CRITICAL: Failed to persist Gemini quota cooldown to audit_logs:', err);
    return {
      active: false,
      cooldownUntilIso: '',
      remainingSeconds: 0,
      reason: `${sanitizedReason} (Warning: database persistence failed; cross-request cooldown was not saved.)`,
      persisted: false,
    };
  }
}

export async function clearGeminiQuotaCooldownInTransaction(
  tx: AuditLogTxLike,
  actor: 'owner' | 'system' = 'owner',
  reason = 'Explicitly cleared by owner.',
  nowMs = Date.now(),
): Promise<number> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(CAST(${GEMINI_CONTROL_ADVISORY_LOCK_ID} AS bigint))`);
  const sanitizedReason = sanitizeAiErrorMessage(reason) || 'Explicitly cleared by owner.';
  const nowIso = new Date(nowMs).toISOString();
  const inserted = await tx
    .insert(auditLogs)
    .values({
      eventType: GEMINI_COOLDOWN_CLEARED_EVENT,
      jobId: null,
      applicationId: null,
      actor,
      summary: `Cleared Gemini quota cooldown (${sanitizedReason}).`.slice(0, 500),
      detailsJson: JSON.stringify({
        clearedAtIso: nowIso,
        reason: sanitizedReason,
      }).slice(0, 4000),
      createdAt: nowIso,
    })
    .returning({ id: auditLogs.id });
  return Number(inserted[0]?.id ?? 0);
}

export async function clearGeminiQuotaCooldown(
  actor: 'owner' | 'system' = 'owner',
  reason = 'Explicitly cleared by owner.',
): Promise<void> {
  await ensureInitialized();
  try {
    await db.transaction(async (tx) => {
      await clearGeminiQuotaCooldownInTransaction(tx as unknown as AuditLogTxLike, actor, reason);
    });
  } catch (err) {
    console.error('CRITICAL: Failed to clear Gemini quota cooldown in audit_logs:', err);
    throw new Error('Failed to persist Gemini cooldown reset to database.', { cause: err });
  }
}

export async function tryAcquireGeminiLeaseInTransaction(
  tx: AuditLogTxLike,
  options: {
    actor: 'webhook' | 'owner' | 'scheduler' | 'system';
    ttlSeconds?: number;
    nowMs?: number;
    leaseId?: string;
  },
): Promise<Omit<GeminiExecutionLease, 'release'>> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(CAST(${GEMINI_CONTROL_ADVISORY_LOCK_ID} AS bigint))`);

  const nowMs = options.nowMs ?? Date.now();
  const ttlSeconds = Math.max(15, options.ttlSeconds ?? DEFAULT_GEMINI_LEASE_TTL_SECONDS);
  const latestRows = await tx
    .select({
      id: auditLogs.id,
      eventType: auditLogs.eventType,
      detailsJson: auditLogs.detailsJson,
      actor: auditLogs.actor,
    })
    .from(auditLogs)
    .where(inArray(auditLogs.eventType, [GEMINI_LEASE_ACQUIRED_EVENT, GEMINI_LEASE_RELEASED_EVENT]))
    .orderBy(desc(auditLogs.id))
    .limit(1);

  const latest = latestRows[0];
  if (latest && latest.eventType === GEMINI_LEASE_ACQUIRED_EVENT) {
    const details = safeJsonValue<{ leaseId?: string; expiresAtIso?: string; actor?: string }>(
      latest.detailsJson || '{}',
      {},
    );
    const expiresMs = Date.parse(details.expiresAtIso || '');
    if (!Number.isNaN(expiresMs) && expiresMs > nowMs) {
      return {
        acquired: false,
        leaseId: '',
        holder: String(details.actor || latest.actor || 'other'),
        expiresAtIso: new Date(expiresMs).toISOString(),
      };
    }
  }

  const leaseId = options.leaseId || randomUUID();
  const expiresAtIso = new Date(nowMs + ttlSeconds * 1000).toISOString();
  const nowIso = new Date(nowMs).toISOString();
  await tx.insert(auditLogs).values({
    eventType: GEMINI_LEASE_ACQUIRED_EVENT,
    jobId: null,
    applicationId: null,
    actor: options.actor,
    summary: `Acquired Gemini AI execution lease for ${options.actor} until ${expiresAtIso}.`.slice(0, 500),
    detailsJson: JSON.stringify({
      leaseId,
      actor: options.actor,
      expiresAtIso,
      ttlSeconds,
    }).slice(0, 4000),
    createdAt: nowIso,
  });

  return {
    acquired: true,
    leaseId,
    holder: options.actor,
    expiresAtIso,
  };
}

export async function releaseGeminiLeaseInTransaction(
  tx: AuditLogTxLike,
  leaseId: string,
  actor: 'webhook' | 'owner' | 'scheduler' | 'system',
  nowMs = Date.now(),
): Promise<boolean> {
  if (!leaseId) return false;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(CAST(${GEMINI_CONTROL_ADVISORY_LOCK_ID} AS bigint))`);

  const latestRows = await tx
    .select({
      id: auditLogs.id,
      eventType: auditLogs.eventType,
      detailsJson: auditLogs.detailsJson,
    })
    .from(auditLogs)
    .where(inArray(auditLogs.eventType, [GEMINI_LEASE_ACQUIRED_EVENT, GEMINI_LEASE_RELEASED_EVENT]))
    .orderBy(desc(auditLogs.id))
    .limit(1);

  const latest = latestRows[0];
  if (!latest || latest.eventType !== GEMINI_LEASE_ACQUIRED_EVENT) {
    return false;
  }
  const details = safeJsonValue<{ leaseId?: string }>(latest.detailsJson || '{}', {});
  if (details.leaseId !== leaseId) {
    return false;
  }

  await tx.insert(auditLogs).values({
    eventType: GEMINI_LEASE_RELEASED_EVENT,
    jobId: null,
    applicationId: null,
    actor,
    summary: `Released Gemini AI execution lease (${actor}).`.slice(0, 500),
    detailsJson: JSON.stringify({ leaseId, actor, releasedAtIso: new Date(nowMs).toISOString() }).slice(0, 4000),
    createdAt: new Date(nowMs).toISOString(),
  });
  return true;
}

export async function acquireDbGeminiLease(
  options: { actor: 'webhook' | 'owner' | 'scheduler' | 'system'; ttlSeconds?: number } = { actor: 'webhook' },
): Promise<GeminiExecutionLease> {
  try {
    await ensureInitialized();
    const res = await db.transaction(async (tx) =>
      tryAcquireGeminiLeaseInTransaction(tx as unknown as AuditLogTxLike, options),
    );
    if (!res.acquired) {
      return { ...res, release: async () => {} };
    }
    return {
      ...res,
      release: async () => {
        try {
          await db.transaction(async (tx) => {
            await releaseGeminiLeaseInTransaction(tx as unknown as AuditLogTxLike, res.leaseId, options.actor);
          });
        } catch (err) {
          console.error('Failed to release DB Gemini execution lease (will auto-expire via TTL):', err);
        }
      },
    };
  } catch (err) {
    console.error('CRITICAL: Failed to acquire DB Gemini execution lease; skipping Gemini calls fail-closed:', err);
    return {
      acquired: false,
      leaseId: '',
      holder: 'db_error',
      expiresAtIso: '',
      error: sanitizeAiErrorMessage(err instanceof Error ? err.message : 'Database lease acquisition failed'),
      release: async () => {},
    };
  }
}

export interface EmailBatchIngestionResult {
  inserted: number;
  duplicates: number;
  expired: number;
  locationExcluded: number;
  aiAttemptsUsed: number;
  geminiCallsUsed: number;
  aiQuotaExhausted: boolean;
  cooldownActive: boolean;
  cooldownPersisted: boolean;
  cooldownUntil: string;
  aiNotice: string;
  insertedJobIds: number[];
  matchingResults: Array<Record<string, unknown>>;
  parseErrors: string[];
}

export async function ingestEmailCandidatesWithBudget(
  candidates: DiscoveredCandidate[],
  options: {
    actor: 'webhook' | 'owner';
    runAiMatch: boolean;
    notifyWhatsApp?: boolean;
    maxAiAttempts?: number;
    sharedBudget?: GeminiCallBudget;
    expectedCooldownMaxEventId?: number;
    validateUrl?: (url: string) => Promise<void>;
    storeCandidate?: typeof storeCandidateAndMatch;
    isGeminiReady?: () => boolean;
    checkCooldown?: () => Promise<GeminiCooldownState>;
    persistCooldown?: (
      errorMessage: string,
      opts?: { actor?: 'system' | 'owner' | 'webhook' | 'scheduler'; minutes?: number; expectedMaxEventId?: number },
    ) => Promise<GeminiCooldownState>;
    acquireLease?: (opts: {
      actor: 'webhook' | 'owner' | 'scheduler' | 'system';
      ttlSeconds?: number;
    }) => Promise<GeminiExecutionLease>;
    analyzeJobFn?: typeof analyzeJobWithGemini;
    prepareAppFn?: typeof prepareApplicationWithGemini;
  },
): Promise<EmailBatchIngestionResult> {
  const cap = Math.max(
    0,
    Math.min(MAX_GEMINI_CALLS_PER_EMAIL_BATCH, options.maxAiAttempts ?? MAX_GEMINI_CALLS_PER_EMAIL_BATCH),
  );
  const geminiReady = (options.isGeminiReady ?? isGeminiConfigured)();
  const validateUrl = options.validateUrl ?? validateOutboundUrl;
  const storeCandidate = options.storeCandidate ?? storeCandidateAndMatch;

  const budget = options.sharedBudget ?? createGeminiCallBudget(cap);
  const isMockedStoreWithoutCooldownHook = Boolean(options.storeCandidate) && !options.checkCooldown;
  const checkCooldownFn =
    options.sharedBudget || isMockedStoreWithoutCooldownHook
      ? undefined
      : (options.checkCooldown ?? getActiveGeminiCooldown);
  const persistCooldownFn =
    options.storeCandidate && !options.persistCooldown
      ? undefined
      : (options.persistCooldown ?? recordGeminiQuotaCooldown);
  const acquireLeaseFn =
    options.sharedBudget || (Boolean(options.storeCandidate) && !options.acquireLease)
      ? undefined
      : (options.acquireLease ?? acquireDbGeminiLease);

  let baselineCooldownEventId = options.expectedCooldownMaxEventId;
  let cooldownActive = false;
  let cooldownPersisted = false;
  let cooldownUntil = '';
  let aiNotice = '';

  if (options.runAiMatch && geminiReady && checkCooldownFn && !budget.quotaExhausted) {
    const cooldown = await checkCooldownFn();
    baselineCooldownEventId = cooldown.latestEventId;
    if (cooldown.active) {
      cooldownActive = true;
      cooldownPersisted = true;
      cooldownUntil = cooldown.cooldownUntilIso;
      budget.quotaExhausted = true;
      budget.cooldownTriggered = true;
      budget.quotaErrorMessage = `Gemini quota cooldown active until ${cooldown.cooldownUntilIso}; eligible jobs saved as New for automatic scheduler backlog scoring.`;
      aiNotice = budget.quotaErrorMessage;
    }
  } else if (budget.quotaExhausted) {
    cooldownActive = budget.cooldownTriggered;
    cooldownPersisted = budget.cooldownTriggered;
    aiNotice = budget.quotaErrorMessage;
  }

  let lease: GeminiExecutionLease | null = null;
  if (options.runAiMatch && geminiReady && acquireLeaseFn && !budget.quotaExhausted) {
    lease = await acquireLeaseFn({ actor: options.actor, ttlSeconds: DEFAULT_GEMINI_LEASE_TTL_SECONDS });
    if (!lease.acquired) {
      budget.quotaExhausted = true;
      aiNotice = lease.error
        ? `Unable to verify cross-request AI lock (${lease.error}); eligible jobs saved as New for automatic scheduler backlog scoring.`
        : `Another Gemini AI scoring run (${lease.holder}) is currently active; eligible jobs saved as New for automatic scheduler backlog scoring.`;
      budget.quotaErrorMessage = aiNotice;
    }
  }

  let aiAttemptsUsed = 0;
  let geminiCallsThisInvocation = 0;
  let inserted = 0;
  let duplicates = 0;
  let expired = 0;
  let locationExcluded = 0;
  const insertedJobIds: number[] = [];
  const matchingResults: Array<Record<string, unknown>> = [];
  const parseErrors: string[] = [];

  try {
    for (const c of candidates) {
      try {
        await validateUrl(c.jobUrl);
      } catch (err) {
        parseErrors.push(`Skipped URL "${c.jobUrl}": ${err instanceof Error ? err.message : 'blocked'}`);
        continue;
      }

      const shouldRunAiForCandidate = options.runAiMatch && geminiReady && canUseGeminiCall(budget);
      const budgetUsedBefore = budget.usedCalls;

      const outcome = await storeCandidate(c, {
        runAiMatch: shouldRunAiForCandidate,
        actor: options.actor,
        notifyWhatsApp: options.notifyWhatsApp ?? true,
        aiBudget: budget,
        analyzeJobFn: options.analyzeJobFn,
        prepareAppFn: options.prepareAppFn,
        isGeminiReady: options.isGeminiReady,
      });

      if (outcome.outcome === 'duplicate') {
        duplicates += 1;
        continue;
      }
      if (outcome.outcome === 'expired') {
        expired += 1;
        continue;
      }
      if (outcome.outcome === 'location_excluded') {
        locationExcluded += 1;
        continue;
      }

      inserted += 1;
      if (outcome.jobId) {
        insertedJobIds.push(outcome.jobId);
      }

      const sanitizedOutcomeAiError = sanitizeAiErrorMessage(outcome.aiError);
      let effectiveAiError: string | null = sanitizedOutcomeAiError || null;

      if (shouldRunAiForCandidate) {
        const unconfigured = Boolean(sanitizedOutcomeAiError) && /not configured/i.test(sanitizedOutcomeAiError);
        const budgetDelta = budget.usedCalls - budgetUsedBefore;
        let callsForJob = budgetDelta;
        if (budgetDelta === 0 && !unconfigured) {
          const reportedCalls = Math.max(0, Number(outcome.geminiCallsUsed ?? 1));
          const allowedCalls = Math.min(reportedCalls, Math.max(0, budget.maxCalls - budget.usedCalls));
          budget.usedCalls += allowedCalls;
          callsForJob = allowedCalls;
        }
        if (callsForJob > 0) {
          aiAttemptsUsed += 1;
          geminiCallsThisInvocation += callsForJob;
        }

        if (sanitizedOutcomeAiError && isGeminiQuotaOrKeyError(sanitizedOutcomeAiError)) {
          budget.quotaExhausted = true;
          budget.quotaErrorMessage = sanitizedOutcomeAiError;
          aiNotice = sanitizedOutcomeAiError;
          if (!budget.cooldownTriggered && persistCooldownFn) {
            budget.cooldownTriggered = true;
            const persisted = await persistCooldownFn(sanitizedOutcomeAiError, {
              actor: options.actor,
              expectedMaxEventId: baselineCooldownEventId,
            });
            cooldownActive = Boolean(persisted.active);
            cooldownPersisted = Boolean(persisted.persisted ?? persisted.active);
            cooldownUntil = persisted.cooldownUntilIso;
            if (!cooldownPersisted && persisted.reason) {
              aiNotice = persisted.reason;
            }
          }
        } else if (sanitizedOutcomeAiError) {
          aiNotice = sanitizedOutcomeAiError;
        }
      } else if (options.runAiMatch && geminiReady) {
        if (budget.quotaExhausted) {
          effectiveAiError = cooldownUntil
            ? `Gemini quota cooldown active until ${cooldownUntil}; saved as New for automatic scheduler backlog scoring.`
            : budget.quotaErrorMessage || 'AI matching paused due to Gemini quota/cooldown; saved as New for automatic scheduler backlog scoring.';
          if (!aiNotice) aiNotice = effectiveAiError;
        } else if (budget.usedCalls >= budget.maxCalls) {
          effectiveAiError = `Batch Gemini call limit (${budget.maxCalls}) reached; saved as New for automatic scheduler backlog scoring.`;
          if (!aiNotice) aiNotice = effectiveAiError;
        }
      }

      matchingResults.push({
        id: outcome.jobId,
        title: outcome.title,
        company_name: outcome.companyName,
        source_name: outcome.sourceName,
        source_category: outcome.sourceCategory,
        region_bucket: outcome.regionBucket,
        match_score: outcome.matchScore ?? null,
        is_relevant: outcome.isRelevant ?? null,
        status: outcome.status,
        autoPrepared: Boolean(outcome.autoPrepared),
        whatsappStatus: outcome.whatsappStatus || null,
        aiError: effectiveAiError,
      });
    }
  } finally {
    if (lease?.acquired) {
      await lease.release();
    }
  }

  return {
    inserted,
    duplicates,
    expired,
    locationExcluded,
    aiAttemptsUsed,
    geminiCallsUsed: geminiCallsThisInvocation,
    aiQuotaExhausted: budget.quotaExhausted,
    cooldownActive,
    cooldownPersisted,
    cooldownUntil,
    aiNotice,
    insertedJobIds,
    matchingResults,
    parseErrors,
  };
}

export interface EmailBatchInputItem {
  messageId?: string;
  threadId?: string;
  from?: string;
  subject?: string;
  html?: string;
  text?: string;
  rawEmail?: string;
  plain?: string;
  platform?: string;
}

export interface EmailBatchPerEmailResult {
  index: number;
  messageId?: string;
  threadId?: string;
  ok: boolean;
  error?: string;
  detectedPlatform: string;
  parsed: number;
  inserted: number;
  duplicates: number;
  expired: number;
  locationExcluded: number;
  geminiCallsUsed: number;
  aiAttemptsUsed: number;
  parseErrors: string[];
  matchingResults: Array<Record<string, unknown>>;
}

export interface MultiEmailBatchIngestionResult {
  ok: boolean;
  emailsProcessed: number;
  emailsSucceeded: number;
  emailsFailed: number;
  emailResults: EmailBatchPerEmailResult[];
  parsed: number;
  inserted: number;
  duplicates: number;
  expired: number;
  locationExcluded: number;
  geminiCallsUsed: number;
  aiAttemptsUsed: number;
  aiQuotaExhausted: boolean;
  cooldownActive: boolean;
  cooldownPersisted: boolean;
  cooldownUntil: string;
  aiNotice: string;
  parseErrors: string[];
  matchingResults: Array<Record<string, unknown>>;
}

export async function ingestEmailBatchWithBudget(
  emails: EmailBatchInputItem[],
  options: {
    actor: 'webhook' | 'owner';
    runAiMatch: boolean;
    notifyWhatsApp?: boolean;
    maxGeminiCalls?: number;
    validateUrl?: (url: string) => Promise<void>;
    storeCandidate?: typeof storeCandidateAndMatch;
    isGeminiReady?: () => boolean;
    checkCooldown?: () => Promise<GeminiCooldownState>;
    persistCooldown?: (
      errorMessage: string,
      opts?: { actor?: 'system' | 'owner' | 'webhook' | 'scheduler'; minutes?: number; expectedMaxEventId?: number },
    ) => Promise<GeminiCooldownState>;
    acquireLease?: (opts: {
      actor: 'webhook' | 'owner' | 'scheduler' | 'system';
      ttlSeconds?: number;
    }) => Promise<GeminiExecutionLease>;
    analyzeJobFn?: typeof analyzeJobWithGemini;
    prepareAppFn?: typeof prepareApplicationWithGemini;
  },
): Promise<MultiEmailBatchIngestionResult> {
  const cap = Math.max(
    0,
    Math.min(MAX_GEMINI_CALLS_PER_EMAIL_BATCH, options.maxGeminiCalls ?? MAX_GEMINI_CALLS_PER_EMAIL_BATCH),
  );
  const sharedBudget = createGeminiCallBudget(cap);
  const geminiReady = (options.isGeminiReady ?? isGeminiConfigured)();
  const isMockedStoreWithoutCooldownHook = Boolean(options.storeCandidate) && !options.checkCooldown;
  const checkCooldownFn = isMockedStoreWithoutCooldownHook
    ? undefined
    : (options.checkCooldown ?? getActiveGeminiCooldown);
  const persistCooldownFn =
    options.storeCandidate && !options.persistCooldown
      ? undefined
      : (options.persistCooldown ?? recordGeminiQuotaCooldown);
  const acquireLeaseFn =
    Boolean(options.storeCandidate) && !options.acquireLease
      ? undefined
      : (options.acquireLease ?? acquireDbGeminiLease);

  let baselineCooldownEventId: number | undefined;
  let cooldownActive = false;
  let cooldownPersisted = false;
  let cooldownUntil = '';
  let aiNotice = '';

  if (options.runAiMatch && geminiReady && checkCooldownFn) {
    const cooldown = await checkCooldownFn();
    baselineCooldownEventId = cooldown.latestEventId;
    if (cooldown.active) {
      cooldownActive = true;
      cooldownPersisted = true;
      cooldownUntil = cooldown.cooldownUntilIso;
      sharedBudget.quotaExhausted = true;
      sharedBudget.cooldownTriggered = true;
      sharedBudget.quotaErrorMessage = `Gemini quota cooldown active until ${cooldown.cooldownUntilIso}; eligible jobs saved as New for automatic scheduler backlog scoring.`;
      aiNotice = sharedBudget.quotaErrorMessage;
    }
  }

  let lease: GeminiExecutionLease | null = null;
  if (options.runAiMatch && geminiReady && acquireLeaseFn && !sharedBudget.quotaExhausted) {
    lease = await acquireLeaseFn({ actor: options.actor, ttlSeconds: DEFAULT_GEMINI_LEASE_TTL_SECONDS });
    if (!lease.acquired) {
      sharedBudget.quotaExhausted = true;
      aiNotice = lease.error
        ? `Unable to verify cross-request AI lock (${lease.error}); eligible jobs saved as New for automatic scheduler backlog scoring.`
        : `Another Gemini AI scoring run (${lease.holder}) is currently active; eligible jobs saved as New for automatic scheduler backlog scoring.`;
      sharedBudget.quotaErrorMessage = aiNotice;
    }
  }

  const emailResults: EmailBatchPerEmailResult[] = [];
  const allParseErrors: string[] = [];
  const allMatchingResults: Array<Record<string, unknown>> = [];

  let emailsSucceeded = 0;
  let emailsFailed = 0;
  let totalParsed = 0;
  let totalInserted = 0;
  let totalDuplicates = 0;
  let totalExpired = 0;
  let totalLocationExcluded = 0;
  let totalAiAttempts = 0;

  try {
    for (let idx = 0; idx < emails.length; idx++) {
      const item = emails[idx] || {};
      const messageId = typeof item.messageId === 'string' ? item.messageId : undefined;
      const threadId = typeof item.threadId === 'string' ? item.threadId : undefined;
      try {
        const rawEmail = String(item.rawEmail || item.html || item.text || item.plain || '');
        const platformHint = typeof item.platform === 'string' ? item.platform : undefined;
        const subject = typeof item.subject === 'string' ? item.subject : undefined;
        const from = typeof item.from === 'string' ? item.from : undefined;

        const parsedResult = parseEmailAlertContent(rawEmail, platformHint, { subject, from });
        const res = await ingestEmailCandidatesWithBudget(parsedResult.candidates, {
          actor: options.actor,
          runAiMatch: options.runAiMatch,
          notifyWhatsApp: options.notifyWhatsApp ?? true,
          sharedBudget,
          expectedCooldownMaxEventId: baselineCooldownEventId,
          validateUrl: options.validateUrl,
          storeCandidate: options.storeCandidate,
          isGeminiReady: options.isGeminiReady,
          persistCooldown: async (errMsg, opts) => {
            if (persistCooldownFn) {
              const persisted = await persistCooldownFn(errMsg, opts);
              cooldownActive = Boolean(persisted.active);
              cooldownPersisted = Boolean(persisted.persisted ?? persisted.active);
              cooldownUntil = persisted.cooldownUntilIso;
              return persisted;
            }
            return { active: false, cooldownUntilIso: '', remainingSeconds: 0, reason: errMsg, persisted: false };
          },
          analyzeJobFn: options.analyzeJobFn,
          prepareAppFn: options.prepareAppFn,
        });

        const emailParseErrors = [...parsedResult.parseErrors, ...res.parseErrors];
        if (!aiNotice && res.aiNotice) aiNotice = res.aiNotice;

        emailsSucceeded += 1;
        totalParsed += parsedResult.candidates.length;
        totalInserted += res.inserted;
        totalDuplicates += res.duplicates;
        totalExpired += res.expired;
        totalLocationExcluded += res.locationExcluded;
        totalAiAttempts += res.aiAttemptsUsed;
        allParseErrors.push(...emailParseErrors);
        allMatchingResults.push(...res.matchingResults);

        emailResults.push({
          index: idx,
          messageId,
          threadId,
          ok: true,
          detectedPlatform: parsedResult.detectedPlatform,
          parsed: parsedResult.candidates.length,
          inserted: res.inserted,
          duplicates: res.duplicates,
          expired: res.expired,
          locationExcluded: res.locationExcluded,
          geminiCallsUsed: res.geminiCallsUsed,
          aiAttemptsUsed: res.aiAttemptsUsed,
          parseErrors: emailParseErrors,
          matchingResults: res.matchingResults,
        });
      } catch (err) {
        emailsFailed += 1;
        const errMsg = sanitizeAiErrorMessage(
          err instanceof Error ? err.message : 'Failed to process email payload.',
        );
        emailResults.push({
          index: idx,
          messageId,
          threadId,
          ok: false,
          error: errMsg || 'Failed to process email payload.',
          detectedPlatform: item.platform || 'Unknown',
          parsed: 0,
          inserted: 0,
          duplicates: 0,
          expired: 0,
          locationExcluded: 0,
          geminiCallsUsed: 0,
          aiAttemptsUsed: 0,
          parseErrors: [errMsg || 'Failed to process email payload.'],
          matchingResults: [],
        });
      }
    }
  } finally {
    if (lease?.acquired) {
      await lease.release();
    }
  }

  return {
    ok: emailsSucceeded > 0 || emailsFailed === 0,
    emailsProcessed: emails.length,
    emailsSucceeded,
    emailsFailed,
    emailResults,
    parsed: totalParsed,
    inserted: totalInserted,
    duplicates: totalDuplicates,
    expired: totalExpired,
    locationExcluded: totalLocationExcluded,
    geminiCallsUsed: sharedBudget.usedCalls,
    aiAttemptsUsed: totalAiAttempts,
    aiQuotaExhausted: sharedBudget.quotaExhausted,
    cooldownActive,
    cooldownPersisted,
    cooldownUntil,
    aiNotice: aiNotice || sharedBudget.quotaErrorMessage,
    parseErrors: allParseErrors,
    matchingResults: allMatchingResults,
  };
}


