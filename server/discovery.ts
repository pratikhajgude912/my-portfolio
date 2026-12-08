import { analyzeJobWithGemini, isGeminiConfigured } from './ai.ts';
import { db, getProfile, safeJsonValue } from './db.ts';
import { buildDedupeKey, isJobExpired, normalizeJobUrl, stripHtmlToText, validateOutboundUrl } from './security.ts';

export interface DiscoveredCandidate {
  externalId: string;
  companyName: string;
  title: string;
  jobUrl: string;
  location: string;
  workMode: string;
  salaryInfo: string;
  postedAt: string;
  expiresAt: string;
  descriptionText: string;
  sourceName: string;
  sourceId?: number | null;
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

function detectWorkMode(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower.includes('remote')) return 'Remote';
  if (lower.includes('hybrid')) return 'Hybrid';
  if (lower.includes('on-site') || lower.includes('onsite') || lower.includes('in-office')) return 'On-site';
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

    // Many feeds format title as "Role at Company" or "Company - Role"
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

    results.push({
      externalId: guid,
      companyName,
      title,
      jobUrl: link,
      location: stripHtmlToText(extractXmlTag(item, 'location') || ''),
      workMode: detectWorkMode(`${rawTitle} ${desc}`),
      salaryInfo: '',
      postedAt: pubDate,
      expiresAt: '',
      descriptionText: desc,
      sourceName,
      sourceId,
    });
  }
  return results;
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
            const title = String(node.title || '').trim();
            const org = (node.hiringOrganization as Record<string, unknown> | undefined)?.name;
            const companyName = String(org || '').trim() || new URL(url).hostname;
            const desc = stripHtmlToText(String(node.description || ''));
            const jobLoc = node.jobLocation as Record<string, unknown> | Array<Record<string, unknown>> | undefined;
            const locObj = Array.isArray(jobLoc) ? jobLoc[0] : jobLoc;
            const addr = (locObj?.address as Record<string, unknown> | undefined) || {};
            const location = [addr.addressLocality, addr.addressRegion, addr.addressCountry].filter(Boolean).join(', ');
            const salaryObj = node.baseSalary as Record<string, unknown> | undefined;
            const salaryVal = salaryObj?.value as Record<string, unknown> | undefined;
            const salaryInfo = salaryVal
              ? [salaryObj?.currency, salaryVal.minValue || salaryVal.value, salaryVal.maxValue ? `- ${salaryVal.maxValue}` : '', salaryVal.unitText]
                  .filter(Boolean)
                  .join(' ')
              : '';
            return {
              externalId: String(node.identifier || url),
              companyName,
              title,
              jobUrl: url,
              location: location || (node.jobLocationType === 'TELECOMMUTE' ? 'Remote' : ''),
              workMode: node.jobLocationType === 'TELECOMMUTE' ? 'Remote' : detectWorkMode(desc),
              salaryInfo,
              postedAt: String(node.datePosted || ''),
              expiresAt: String(node.validThrough || ''),
              descriptionText: desc,
              sourceName,
              sourceId: null,
            };
          }
        }
      }
    } catch {
      // ignore malformed JSON-LD blocks
    }
  }
  return null;
}

export async function fetchFromPermittedSource(sourceRow: Record<string, unknown>): Promise<{
  candidates: DiscoveredCandidate[];
  error?: string;
}> {
  const sourceId = Number(sourceRow.id);
  const sourceName = String(sourceRow.name);
  const sourceType = String(sourceRow.source_type);
  const endpointUrl = String(sourceRow.endpoint_url);
  const config = safeJsonValue<Record<string, unknown>>(String(sourceRow.config_json || '{}'), {});

  if (sourceType === 'email_alert_webhook' || sourceType === 'manual_url') {
    return { candidates: [] };
  }

  try {
    const validatedUrl = await validateOutboundUrl(endpointUrl);
    const resp = await fetch(validatedUrl.toString(), {
      headers: {
        'User-Agent': 'PRARTS-Job-Assistant/1.0 (+authorized-feed-reader)',
        Accept: 'application/json, application/rss+xml, application/atom+xml, application/xml, text/html',
      },
      signal: AbortSignal.timeout(15000),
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
        const title = String(j.title || '').trim();
        if (!title || !isRelevantDesignTitle(title)) continue;
        candidates.push({
          externalId: String(j.id || j.url || ''),
          companyName: String(j.company_name || 'Unknown'),
          title,
          jobUrl: String(j.url || ''),
          location: String(j.candidate_required_location || 'Remote'),
          workMode: 'Remote',
          salaryInfo: String(j.salary || ''),
          postedAt: String(j.publication_date || ''),
          expiresAt: '',
          descriptionText: stripHtmlToText(String(j.description || '')),
          sourceName,
          sourceId,
        });
      }
      return { candidates };
    }

    if (sourceType === 'arbeitnow_api') {
      const data = JSON.parse(rawBody) as { data?: Array<Record<string, unknown>> };
      const list = Array.isArray(data.data) ? data.data : [];
      const keywords = Array.isArray(config.filterKeywords) ? config.filterKeywords.map(String) : undefined;
      const candidates: DiscoveredCandidate[] = [];
      for (const j of list) {
        const title = String(j.title || '').trim();
        if (!title || !isRelevantDesignTitle(title, keywords)) continue;
        const remote = Boolean(j.remote);
        candidates.push({
          externalId: String(j.slug || j.url || ''),
          companyName: String(j.company_name || 'Unknown'),
          title,
          jobUrl: String(j.url || ''),
          location: String(j.location || ''),
          workMode: remote ? 'Remote' : detectWorkMode(String(j.description || '')),
          salaryInfo: '',
          postedAt: j.created_at ? new Date(Number(j.created_at) * 1000).toISOString() : '',
          expiresAt: '',
          descriptionText: stripHtmlToText(String(j.description || '')),
          sourceName,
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
        const title = String(j.title || '').trim();
        if (!title || !isRelevantDesignTitle(title)) continue;
        const loc = (j.location as Record<string, unknown> | undefined)?.name;
        candidates.push({
          externalId: String(j.id || j.absolute_url || ''),
          companyName: sourceName.replace(/\s*greenhouse.*$/i, '').trim() || sourceName,
          title,
          jobUrl: String(j.absolute_url || ''),
          location: String(loc || ''),
          workMode: detectWorkMode(`${String(loc || '')} ${String(j.content || '')}`),
          salaryInfo: '',
          postedAt: String(j.updated_at || ''),
          expiresAt: '',
          descriptionText: stripHtmlToText(String(j.content || '')),
          sourceName,
          sourceId,
        });
      }
      return { candidates };
    }

    if (sourceType === 'lever_api') {
      const list = JSON.parse(rawBody) as Array<Record<string, unknown>>;
      const candidates: DiscoveredCandidate[] = [];
      for (const j of Array.isArray(list) ? list : []) {
        const title = String(j.text || '').trim();
        if (!title || !isRelevantDesignTitle(title)) continue;
        const cats = (j.categories as Record<string, unknown> | undefined) || {};
        candidates.push({
          externalId: String(j.id || j.hostedUrl || ''),
          companyName: sourceName.replace(/\s*lever.*$/i, '').trim() || sourceName,
          title,
          jobUrl: String(j.hostedUrl || j.applyUrl || ''),
          location: String(cats.location || ''),
          workMode: String(j.workplaceType || detectWorkMode(String(cats.location || ''))),
          salaryInfo: '',
          postedAt: j.createdAt ? new Date(Number(j.createdAt)).toISOString() : '',
          expiresAt: '',
          descriptionText: stripHtmlToText(String(j.descriptionPlain || j.description || '')),
          sourceName,
          sourceId,
        });
      }
      return { candidates };
    }

    if (sourceType === 'rss_atom' || contentType.includes('xml') || rawBody.trim().startsWith('<rss') || rawBody.trim().startsWith('<feed')) {
      return { candidates: parseRssOrAtom(rawBody, sourceName, sourceId) };
    }

    // Career page HTML with public schema.org JobPosting JSON-LD
    if (sourceType === 'career_page_feed') {
      const extracted = extractJsonLdJobPosting(rawBody, validatedUrl.toString(), sourceName);
      if (extracted) {
        return { candidates: [{ ...extracted, sourceId }] };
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
  const validated = await validateOutboundUrl(rawUrl);
  const canonicalUrl = normalizeJobUrl(validated.toString());
  const host = validated.hostname.toLowerCase();

  // Do not attempt to scrape LinkedIn or Naukri web pages; direct users to authorized email alerts or manual paste
  if (host.includes('linkedin.com') || host.includes('naukri.com')) {
    return {
      canonicalUrl,
      extracted: { jobUrl: canonicalUrl },
      fetchNotice:
        'LinkedIn and Naukri pages restrict automated fetching. Please paste the job title, company, and description below, or ingest via your Job Alert Email.',
    };
  }

  try {
    const resp = await fetch(canonicalUrl, {
      headers: {
        'User-Agent': 'PRARTS-Job-Assistant/1.0 (+single-url-metadata-reader)',
        Accept: 'text/html, application/json',
      },
      signal: AbortSignal.timeout(10000),
    });

    if (!resp.ok) {
      return {
        canonicalUrl,
        extracted: { jobUrl: canonicalUrl },
        fetchNotice: `Page returned HTTP ${resp.status}. Please enter or paste the job description manually below.`,
      };
    }

    const body = await resp.text();
    const jsonLd = extractJsonLdJobPosting(body, canonicalUrl, 'Manual URL');
    if (jsonLd) {
      return {
        canonicalUrl,
        extracted: jsonLd,
        fetchNotice: 'Structured JobPosting metadata extracted from the official page.',
      };
    }

    const titleMatch = body.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const metaDescMatch = body.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);
    return {
      canonicalUrl,
      extracted: {
        jobUrl: canonicalUrl,
        title: titleMatch ? stripHtmlToText(titleMatch[1]).slice(0, 140) : '',
        descriptionText: metaDescMatch ? stripHtmlToText(metaDescMatch[1]) : '',
      },
      fetchNotice: 'Basic page title extracted. Review or paste the full job description below for accurate AI matching.',
    };
  } catch {
    return {
      canonicalUrl,
      extracted: { jobUrl: canonicalUrl },
      fetchNotice: 'Could not read remote page automatically. Paste the job details below to add and analyze.',
    };
  }
}

export function parseEmailAlertContent(rawEmail: string, platformHint?: string): DiscoveredCandidate[] {
  const text = String(rawEmail || '').trim();
  if (!text) return [];

  const lower = text.toLowerCase();
  const detectedPlatform =
    platformHint ||
    (lower.includes('naukri.com') ? 'Naukri Job Alert' : lower.includes('linkedin.com') ? 'LinkedIn Job Alert' : 'Authorized Email Alert');

  // Extract official LinkedIn, Naukri, or company career URLs present in the alert email
  const urlMatches = [...text.matchAll(/https?:\/\/[^\s<>)"']+/gi)].map((m) => m[0]);
  const jobUrls = urlMatches.filter((u) => {
    const lu = u.toLowerCase();
    return (
      lu.includes('linkedin.com/jobs/view') ||
      lu.includes('linkedin.com/comm/jobs/view') ||
      lu.includes('naukri.com/job-listings') ||
      lu.includes('greenhouse.io') ||
      lu.includes('lever.co') ||
      lu.includes('careers') ||
      lu.includes('jobs')
    );
  });

  const uniqueUrls = [...new Set((jobUrls.length > 0 ? jobUrls : urlMatches).map(normalizeJobUrl))].slice(0, 15);
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (uniqueUrls.length === 0) {
    return [];
  }

  const candidates: DiscoveredCandidate[] = [];
  for (const jobUrl of uniqueUrls) {
    // Try finding nearby lines mentioning this URL or fall back to structured Subject/Title lines
    const urlIdx = lines.findIndex((l) => l.includes(jobUrl) || l.includes(jobUrl.split('?')[0]));
    const contextSlice = urlIdx >= 0 ? lines.slice(Math.max(0, urlIdx - 4), urlIdx + 3) : lines.slice(0, 6);
    const contextText = contextSlice.join('\n');

    let title = '';
    let companyName = '';
    let location = '';
    let salaryInfo = '';

    for (const l of contextSlice) {
      if (l.startsWith('http')) continue;
      if (/^subject:/i.test(l)) {
        const sub = l.replace(/^subject:/i, '').trim();
        if (!title) title = sub.slice(0, 100);
        continue;
      }
      if (/^(title|role|position):/i.test(l)) {
        title = l.replace(/^(title|role|position):/i, '').trim();
      } else if (/^(company|employer):/i.test(l)) {
        companyName = l.replace(/^(company|employer):/i, '').trim();
      } else if (/^(location):/i.test(l)) {
        location = l.replace(/^(location):/i, '').trim();
      } else if (/^(salary|ctc|compensation):/i.test(l)) {
        salaryInfo = l.replace(/^(salary|ctc|compensation):/i, '').trim();
      } else if (!title && l.length >= 4 && l.length <= 90) {
        title = l;
      } else if (title && !companyName && l.length >= 2 && l.length <= 70) {
        companyName = l;
      } else if (title && companyName && !location && l.length <= 60) {
        location = l;
      }
    }

    if (!title) title = 'Design Role from Job Alert';
    if (!companyName) companyName = detectedPlatform;

    candidates.push({
      externalId: jobUrl,
      companyName,
      title,
      jobUrl,
      location,
      workMode: detectWorkMode(`${contextText} ${text}`),
      salaryInfo,
      postedAt: new Date().toISOString(),
      expiresAt: '',
      descriptionText: contextText || text.slice(0, 4000),
      sourceName: detectedPlatform,
      sourceId: null,
    });
  }

  return candidates;
}

export async function storeCandidateAndMatch(
  candidate: DiscoveredCandidate,
  options: { runAiMatch: boolean } = { runAiMatch: true },
): Promise<{
  outcome: 'inserted' | 'duplicate' | 'expired';
  jobId?: number;
  matchScore?: number | null;
  aiError?: string;
}> {
  if (isJobExpired(candidate.expiresAt, candidate.descriptionText)) {
    return { outcome: 'expired' };
  }

  const canonicalUrl = normalizeJobUrl(candidate.jobUrl);
  const dedupeKey = buildDedupeKey(candidate.companyName, candidate.title, canonicalUrl);

  const existing = db.prepare('SELECT id FROM jobs WHERE dedupe_key = ? OR job_url = ?').get(dedupeKey, canonicalUrl) as
    | { id: number }
    | undefined;
  if (existing) {
    return { outcome: 'duplicate', jobId: existing.id };
  }

  const now = new Date().toISOString();
  const insertRes = db
    .prepare(`
      INSERT INTO jobs (
        dedupe_key, external_id, source_id, source_name, company_name, title, job_url,
        location, work_mode, salary_info, posted_at, expires_at, is_expired,
        description_text, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'New', ?, ?)
    `)
    .run(
      dedupeKey,
      candidate.externalId || canonicalUrl,
      candidate.sourceId ?? null,
      candidate.sourceName,
      candidate.companyName.trim(),
      candidate.title.trim(),
      canonicalUrl,
      candidate.location.trim(),
      candidate.workMode.trim(),
      candidate.salaryInfo.trim(),
      candidate.postedAt || now,
      candidate.expiresAt || '',
      candidate.descriptionText.slice(0, 20000),
      now,
      now,
    );

  const jobId = Number(insertRes.lastInsertRowid);

  if (!options.runAiMatch || !isGeminiConfigured()) {
    return {
      outcome: 'inserted',
      jobId,
      matchScore: null,
      aiError: !isGeminiConfigured() ? 'GEMINI_API_KEY not configured yet; saved with status New.' : undefined,
    };
  }

  try {
    const profile = getProfile();
    const analysis = await analyzeJobWithGemini(
      {
        title: candidate.title,
        companyName: candidate.companyName,
        location: candidate.location,
        workMode: candidate.workMode,
        salaryInfo: candidate.salaryInfo,
        sourceName: candidate.sourceName,
        descriptionText: candidate.descriptionText,
      },
      profile,
    );

    const nextStatus = analysis.matchScore >= 70 ? 'Awaiting Approval' : 'Matched';
    db.prepare(`
      UPDATE jobs
      SET match_score = ?,
          matching_skills_json = ?,
          missing_skills_json = ?,
          experience_suitability = ?,
          responsibilities_json = ?,
          location = ?,
          work_mode = ?,
          salary_info = ?,
          recommended_resume = ?,
          ai_rationale = ?,
          ai_model = ?,
          status = ?,
          updated_at = ?
      WHERE id = ?
    `).run(
      analysis.matchScore,
      JSON.stringify(analysis.matchingSkills),
      JSON.stringify(analysis.missingOrPreferredSkills),
      analysis.experienceSuitability,
      JSON.stringify(analysis.responsibilities),
      analysis.location,
      analysis.workMode,
      analysis.salaryInfo,
      analysis.recommendedResume,
      analysis.rationale,
      'gemini-4-hydrogen',
      nextStatus,
      new Date().toISOString(),
      jobId,
    );

    return { outcome: 'inserted', jobId, matchScore: analysis.matchScore };
  } catch (err) {
    return {
      outcome: 'inserted',
      jobId,
      matchScore: null,
      aiError: err instanceof Error ? err.message : 'AI analysis failed',
    };
  }
}
