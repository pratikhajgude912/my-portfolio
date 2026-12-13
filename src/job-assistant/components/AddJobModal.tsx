import React, { useState } from 'react';
import { X, Link as LinkIcon, Mail, Search, Sparkles } from 'lucide-react';
import { apiRequest } from '../api.ts';

interface AddJobModalProps {
  token: string;
  onClose: () => void;
  onAdded: (message: string) => void;
  onUnauthorized: () => void;
}

const SMART_NOISE_LINE_RE =
  /^(?:promoted|sponsored|easy apply|actively recruiting|fast responder|top applicant|you'?re a top applicant|be an early applicant|save|saved|apply|apply now|share|show more|show less|report this job|set alert for similar jobs|about the job|job description|people you can reach out to|\d+\+?\s+applicants?|be among the first \d+ applicants?|(?:re)?posted\s+\d+\s+(?:minute|hour|day|week|month)s?\s+ago(?:\s*·.*)?|\d+(?:\.\d+)?\s*(?:★|⭐|stars?)?(?:\s*\(\s*\d+\+?\s*reviews?\s*\))?|\(\s*\d+\+?\s*reviews?\s*\)|\d+\+?\s*reviews?)$/i;

const SMART_LOCATION_HINT_RE =
  /\b(india|pune|mumbai|navi mumbai|thane|bengaluru|bangalore|hyderabad|secunderabad|chennai|delhi|new delhi|delhi ncr|gurgaon|gurugram|noida|greater noida|faridabad|ghaziabad|kolkata|ahmedabad|surat|vadodara|jaipur|indore|kochi|chandigarh|mohali|coimbatore|nagpur|nashik|bhopal|lucknow|bhubaneswar|mysuru|mysore|maharashtra|karnataka|telangana|tamil nadu|haryana|uttar pradesh|gujarat|west bengal|kerala|rajasthan|london|united kingdom|uk|usa|united states|singapore|dubai|uae|canada|germany|australia|remote)\b/i;

function cleanSmartPasteLine(raw: string): string {
  return (raw || '')
    .replace(/\s*\(\s*\d+\+?\s*reviews?\s*\)\s*/gi, ' ')
    .replace(/\s+\d+(?:\.\d+)?\s*(?:★|⭐|stars?\b)/gi, ' ')
    .replace(/[★⭐]+/g, ' ')
    .replace(/\b\d+\+?\s*reviews?\b/gi, ' ')
    .replace(
      /(?:^|\s*[·|•\-–—]\s*|\s*\(\s*)(?:promoted|sponsored|easy apply|actively recruiting|fast responder|be an early applicant|\d+\+?\s+applicants?)(?:\s*\))?(?=$|\s*[·|•\-–—])/gi,
      ' ',
    )
    .replace(/\s{2,}/g, ' ')
    .replace(/^[·|•\s]+|[·|•\s]+$/g, '')
    .trim();
}

function detectWorkModeClient(raw: string): string {
  const lower = (raw || '').toLowerCase();
  if (lower.includes('remote') || lower.includes('work from home') || /\bwfh\b/.test(lower)) return 'Remote';
  if (lower.includes('hybrid')) return 'Hybrid';
  if (lower.includes('on-site') || lower.includes('onsite') || lower.includes('in-office')) return 'On-site';
  return 'Not specified';
}

function extractUrlSlugHints(rawUrl: string): {
  title?: string;
  companyName?: string;
  location?: string;
  experienceRequired?: string;
} {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname;

    if (host === 'naukri.com' || host.endsWith('.naukri.com')) {
      // e.g. /job-listings-senior-graphic-designer-razorpay-bengaluru-3-to-6-years-123456
      const expMatch = path.match(/-(\d{1,2}-to-\d{1,2}-years?|\d{1,2}-\d{1,2}-years?)/i);
      const experienceRequired = expMatch ? expMatch[1].replace(/-/g, ' ') : undefined;
      const cleanedSlug = path
        .replace(/^\/job-listings-?/i, '')
        .replace(/^\/jd\//i, '')
        .replace(/-\d{6,}$/, '')
        .replace(/-(\d{1,2}-to-\d{1,2}-years?|\d{1,2}-\d{1,2}-years?).*$/i, '');
      const knownCityMatch = cleanedSlug.match(
        /-(pune|mumbai|navi-mumbai|bengaluru|bangalore|hyderabad|chennai|delhi|new-delhi|gurugram|gurgaon|noida|kolkata|ahmedabad|india)(?:-[a-z-]+)*$/i,
      );
      const location = knownCityMatch
        ? knownCityMatch[1]
            .split('-')
            .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
            .join(' ')
        : undefined;
      const roleAndCompanySlug = knownCityMatch
        ? cleanedSlug.slice(0, knownCityMatch.index)
        : cleanedSlug;
      const words = roleAndCompanySlug
        .split('-')
        .filter(Boolean)
        .map((w) => (/^(ui|ux)$/i.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)));

      const title = words.length > 0 ? words.slice(0, Math.min(words.length, 5)).join(' ') : undefined;
      return { title, location, experienceRequired };
    }
  } catch {
    // Ignore invalid URL syntax while typing.
  }
  return {};
}

function parseSmartJobText(
  rawText: string,
  currentUrl: string,
): {
  title: string;
  companyName: string;
  location: string;
  workMode: string;
  experienceRequired: string;
  salaryInfo: string;
  descriptionText: string;
} {
  const urlHints = extractUrlSlugHints(currentUrl);
  const rawLines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let title = '';
  let companyName = '';
  let location = '';
  let workMode = 'Not specified';
  let experienceRequired = '';
  let salaryInfo = '';
  const keptDescLines: string[] = [];

  for (const rawLine of rawLines) {
    if (/^https?:\/\//i.test(rawLine)) continue;
    const line = cleanSmartPasteLine(rawLine);
    if (!line) continue;
    if (SMART_NOISE_LINE_RE.test(line)) continue;

    keptDescLines.push(line);

    if (/^(?:title|role|position|job title):/i.test(line) && !title) {
      title = cleanSmartPasteLine(line.replace(/^(?:title|role|position|job title):/i, ''));
      continue;
    }
    if (/^(?:company|employer|organization):/i.test(line) && !companyName) {
      companyName = cleanSmartPasteLine(line.replace(/^(?:company|employer|organization):/i, ''));
      continue;
    }
    if (/^(?:location|city):/i.test(line) && !location) {
      const val = cleanSmartPasteLine(line.replace(/^(?:location|city):/i, ''));
      location = val.replace(/\s*\((remote|hybrid|on-?site)\)\s*/gi, '').trim() || val;
      if (workMode === 'Not specified') workMode = detectWorkModeClient(val);
      continue;
    }
    if (/^(?:experience|exp):/i.test(line) && !experienceRequired) {
      experienceRequired = line.replace(/^(?:experience|exp):/i, '').trim();
      continue;
    }
    if (/^(?:salary|ctc|compensation|package):/i.test(line) && !salaryInfo) {
      salaryInfo = line.replace(/^(?:salary|ctc|compensation|package):/i, '').trim();
      continue;
    }

    if (line.includes('·') || line.includes('|') || line.includes('•')) {
      const parts = line
        .split(/[·|•]/)
        .map((p) => cleanSmartPasteLine(p))
        .filter(Boolean);
      for (const part of parts) {
        if (SMART_NOISE_LINE_RE.test(part)) continue;
        if (/^(?:full[- ]?time|part[- ]?time|contract|internship|permanent)$/i.test(part)) continue;
        if (
          !experienceRequired &&
          /\b\d{1,2}\s*(?:-|to|–)\s*\d{1,2}\s*(?:yrs?|years?)\b|\b\d{1,2}\+\s*(?:yrs?|years?)/i.test(part)
        ) {
          experienceRequired = part;
        } else if (!salaryInfo && /(₹|inr|lpa|lacs?|lakhs?|usd|\$|not disclosed)/i.test(part)) {
          salaryInfo = part;
        } else if (!location && (SMART_LOCATION_HINT_RE.test(part) || /\b(remote|hybrid|on-?site)\b/i.test(part))) {
          location = part.replace(/\s*\((remote|hybrid|on-?site)\)\s*/gi, '').trim() || part;
          if (workMode === 'Not specified') workMode = detectWorkModeClient(part);
        } else if (!title && part.length >= 4 && part.length <= 100) {
          title = part;
        } else if (title && !companyName && part.length >= 2 && part.length <= 75) {
          companyName = part;
        }
      }
      continue;
    }

    if (
      !experienceRequired &&
      /\b\d{1,2}\s*(?:-|to|–)\s*\d{1,2}\s*(?:yrs?|years?)\b|\b\d{1,2}\+\s*(?:yrs?|years?)/i.test(line) &&
      line.length <= 45
    ) {
      experienceRequired = line;
      continue;
    }
    if (!salaryInfo && /(₹|inr|lpa|lacs?|lakhs?|not disclosed)/i.test(line) && line.length <= 50) {
      salaryInfo = line;
      continue;
    }
    if (/^(?:key\s*skills?|skills?):/i.test(line)) {
      continue;
    }

    if (!title && line.length >= 4 && line.length <= 100 && !SMART_LOCATION_HINT_RE.test(line)) {
      title = line;
    } else if (title && !companyName && line.length >= 2 && line.length <= 80 && !SMART_LOCATION_HINT_RE.test(line)) {
      companyName = line;
    } else if (!location && line.length <= 90 && (SMART_LOCATION_HINT_RE.test(line) || /\b(remote|hybrid|on-?site)\b/i.test(line))) {
      location = line.replace(/\s*\((remote|hybrid|on-?site)\)\s*/gi, '').trim() || line;
      if (workMode === 'Not specified') workMode = detectWorkModeClient(line);
    }
  }

  if (workMode === 'Not specified') {
    workMode = detectWorkModeClient(`${location}\n${keptDescLines.slice(0, 8).join('\n')}`);
  }

  return {
    title: title || urlHints.title || '',
    companyName: companyName || urlHints.companyName || '',
    location: location || urlHints.location || '',
    workMode,
    experienceRequired: experienceRequired || urlHints.experienceRequired || '',
    salaryInfo,
    descriptionText: keptDescLines.join('\n').slice(0, 15000),
  };
}

export function AddJobModal({ token, onClose, onAdded, onUnauthorized }: AddJobModalProps) {
  const [tab, setTab] = useState<'manual' | 'email'>('manual');

  // Manual URL fields
  const [jobUrl, setJobUrl] = useState('');
  const [title, setTitle] = useState('');
  const [companyName, setCompanyName] = useState('');
  const [location, setLocation] = useState('');
  const [workMode, setWorkMode] = useState('Not specified');
  const [salaryInfo, setSalaryInfo] = useState('');
  const [experienceRequired, setExperienceRequired] = useState('');
  const [expiresAt, setExpiresAt] = useState('');
  const [descriptionText, setDescriptionText] = useState('');
  const [smartPasteText, setSmartPasteText] = useState('');
  const [smartPasteNotice, setSmartPasteNotice] = useState('');
  const [inspectNotice, setInspectNotice] = useState('');
  const [inspecting, setInspecting] = useState(false);

  // Email alert fields
  const [platformHint, setPlatformHint] = useState('auto');
  const [rawEmail, setRawEmail] = useState('');
  const [importReport, setImportReport] = useState<{
    detectedPlatform: string;
    parsed: number;
    inserted: number;
    duplicates: number;
    expired: number;
    locationExcluded?: number;
    parseErrors: string[];
    matchingResults: Array<{
      id: number;
      title: string;
      company_name: string;
      source_name: string;
      region_bucket: string;
      match_score: number | null;
      is_relevant: boolean | null;
      status: string;
      aiError: string | null;
    }>;
  } | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  async function handleInspectUrl() {
    setError('');
    setInspectNotice('');
    if (!jobUrl.trim()) {
      setError('Enter a job URL to inspect.');
      return;
    }
    setInspecting(true);
    try {
      const data = await apiRequest<{
        canonicalUrl: string;
        extracted: {
          title?: string;
          companyName?: string;
          location?: string;
          workMode?: string;
          salaryInfo?: string;
          experienceRequired?: string;
          expiresAt?: string;
          descriptionText?: string;
        };
        fetchNotice: string;
      }>('/jobs/inspect-url', {
        method: 'POST',
        token,
        body: { url: jobUrl },
        onUnauthorized,
      });

      const resolvedUrl = data.canonicalUrl || jobUrl;
      setJobUrl(resolvedUrl);
      const slugHints = extractUrlSlugHints(resolvedUrl);
      const extractedTitle = data.extracted.title || slugHints.title;
      const extractedLocation = data.extracted.location || slugHints.location;
      const extractedExp = data.extracted.experienceRequired || slugHints.experienceRequired;

      if (extractedTitle && !title) setTitle(extractedTitle);
      if (data.extracted.companyName && !companyName) setCompanyName(data.extracted.companyName);
      if (extractedLocation && !location) setLocation(extractedLocation);
      if (data.extracted.workMode) setWorkMode(data.extracted.workMode);
      if (data.extracted.salaryInfo && !salaryInfo) setSalaryInfo(data.extracted.salaryInfo);
      if (extractedExp && !experienceRequired) setExperienceRequired(extractedExp);
      if (data.extracted.expiresAt && !expiresAt) setExpiresAt(data.extracted.expiresAt.slice(0, 10));
      if (data.extracted.descriptionText && !descriptionText) setDescriptionText(data.extracted.descriptionText);
      setInspectNotice(data.fetchNotice);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to inspect URL.');
    } finally {
      setInspecting(false);
    }
  }

  function handleSmartPasteFill() {
    setError('');
    setSmartPasteNotice('');
    if (!smartPasteText.trim()) {
      setError('Paste copied job text from LinkedIn, Naukri, or a career page first.');
      return;
    }
    const parsed = parseSmartJobText(smartPasteText, jobUrl);
    const populated: string[] = [];
    if (parsed.title) {
      setTitle(parsed.title);
      populated.push('Title');
    }
    if (parsed.companyName) {
      setCompanyName(parsed.companyName);
      populated.push('Company');
    }
    if (parsed.location) {
      setLocation(parsed.location);
      populated.push('Location');
    }
    if (parsed.workMode && parsed.workMode !== 'Not specified') {
      setWorkMode(parsed.workMode);
      populated.push('Work Mode');
    }
    if (parsed.experienceRequired) {
      setExperienceRequired(parsed.experienceRequired);
      populated.push('Experience');
    }
    if (parsed.salaryInfo) {
      setSalaryInfo(parsed.salaryInfo);
      populated.push('Salary');
    }
    if (parsed.descriptionText) {
      setDescriptionText(parsed.descriptionText);
      populated.push('Description');
    }
    setSmartPasteNotice(
      populated.length > 0
        ? `Auto-filled ${populated.join(', ')}. Review the fields below before saving.`
        : 'Copied text did not contain recognizable fields; please verify manually.',
    );
  }

  async function handleManualSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      const res = await apiRequest<{ job: { title: string }; aiError?: string }>('/jobs/manual', {
        method: 'POST',
        token,
        body: {
          jobUrl,
          title,
          companyName,
          location,
          workMode,
          salaryInfo,
          experienceRequired,
          expiresAt,
          descriptionText,
          sourceName: 'Manual Job URL',
        },
        onUnauthorized,
      });
      const note = res.aiError ? ` (${res.aiError})` : '';
      onAdded(`Added "${res.job.title}"${note}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save job.');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleEmailIngest(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setImportReport(null);
    setSubmitting(true);
    try {
      const res = await apiRequest<{
        detectedPlatform: string;
        parsed: number;
        inserted: number;
        duplicates: number;
        expired: number;
        locationExcluded?: number;
        parseErrors: string[];
        matchingResults: Array<{
          id: number;
          title: string;
          company_name: string;
          source_name: string;
          region_bucket: string;
          match_score: number | null;
          is_relevant: boolean | null;
          status: string;
          aiError: string | null;
        }>;
      }>('/ingest/email-alert', {
        method: 'POST',
        token,
        body: { rawEmail, platform: platformHint },
        onUnauthorized,
      });
      setImportReport(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not parse job alert email.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
      <div className="w-full max-w-2xl bg-[#111215] border border-[#23252A] rounded-xl max-h-[90vh] flex flex-col">
        <div className="flex items-center justify-between px-6 py-4 border-b border-[#23252A]">
          <div>
            <h2 className="text-base font-semibold text-white">Add Permitted Job Lead</h2>
            <p className="text-xs text-[#A1A1AA] mt-0.5">
              Import genuine LinkedIn / Naukri alert emails or add an official job URL. No scraping or account credentials stored.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="p-2 rounded-lg text-[#A1A1AA] hover:text-white hover:bg-[#1A1C21] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-6 pt-4 flex items-center gap-2 border-b border-[#23252A] pb-3">
          <button
            type="button"
            onClick={() => {
              setTab('email');
              setError('');
            }}
            className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-medium cursor-pointer transition-colors ${
              tab === 'email' ? 'bg-[#1F2127] text-white border border-[#32353E]' : 'text-[#A1A1AA] hover:text-white'
            }`}
          >
            <Mail className="w-3.5 h-3.5" />
            LinkedIn / Naukri Email Import
          </button>
          <button
            type="button"
            onClick={() => {
              setTab('manual');
              setError('');
            }}
            className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-medium cursor-pointer transition-colors ${
              tab === 'manual' ? 'bg-[#1F2127] text-white border border-[#32353E]' : 'text-[#A1A1AA] hover:text-white'
            }`}
          >
            <LinkIcon className="w-3.5 h-3.5" />
            Manual Job URL
          </button>
        </div>

        <div className="p-6 overflow-y-auto space-y-4">
          {error && (
            <div role="alert" className="rounded-lg border border-red-900/60 bg-red-950/40 px-3.5 py-2.5 text-sm text-red-200">
              {error}
            </div>
          )}

          {tab === 'manual' ? (
            <form onSubmit={handleManualSubmit} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-[#D4D4D8] mb-1.5">Official Application URL *</label>
                <div className="flex gap-2">
                  <input
                    type="url"
                    required
                    value={jobUrl}
                    onChange={(e) => setJobUrl(e.target.value)}
                    placeholder="https://www.linkedin.com/jobs/view/... or https://www.naukri.com/job-listings-..."
                    className="flex-1 rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-sm text-white placeholder:text-[#52525B] focus:outline-none focus:border-[#E24A1A]"
                  />
                  <button
                    type="button"
                    onClick={handleInspectUrl}
                    disabled={inspecting}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-[#2F323A] bg-[#181A1F] text-xs font-medium text-white hover:bg-[#22252C] whitespace-nowrap cursor-pointer"
                  >
                    <Search className="w-3.5 h-3.5" />
                    {inspecting ? 'Reading...' : 'Inspect URL'}
                  </button>
                </div>
                {inspectNotice && <p className="text-xs text-[#FFD985] mt-1.5">{inspectNotice}</p>}
              </div>

              <div className="rounded-lg border border-[#23252A] bg-[#0D0E12] p-3.5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label className="block text-xs font-medium text-[#D4D4D8]">
                    Smart Paste Job Text (LinkedIn / Naukri / Career Post)
                  </label>
                  <button
                    type="button"
                    onClick={handleSmartPasteFill}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#2F323A] bg-[#181A1F] text-xs font-medium text-[#FFD985] hover:bg-[#22252C] cursor-pointer"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    Auto-Fill Fields from Text
                  </button>
                </div>
                <textarea
                  rows={3}
                  value={smartPasteText}
                  onChange={(e) => setSmartPasteText(e.target.value)}
                  placeholder="Paste copied job header & description from LinkedIn or Naukri (no website fetching needed)..."
                  className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-xs text-white placeholder:text-[#52525B] focus:outline-none focus:border-[#E24A1A]"
                />
                {smartPasteNotice && <p className="text-xs text-[#FFD985]">{smartPasteNotice}</p>}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-[#D4D4D8] mb-1.5">Job Title *</label>
                  <input
                    type="text"
                    required
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="Senior Visual Designer"
                    className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-sm text-white focus:outline-none focus:border-[#E24A1A]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#D4D4D8] mb-1.5">Company Name *</label>
                  <input
                    type="text"
                    required
                    value={companyName}
                    onChange={(e) => setCompanyName(e.target.value)}
                    placeholder="Acme Studio"
                    className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-sm text-white focus:outline-none focus:border-[#E24A1A]"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                <div>
                  <label className="block text-xs font-medium text-[#D4D4D8] mb-1.5">Location</label>
                  <input
                    type="text"
                    value={location}
                    onChange={(e) => setLocation(e.target.value)}
                    placeholder="Pune, India"
                    className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-sm text-white focus:outline-none focus:border-[#E24A1A]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#D4D4D8] mb-1.5">Work Mode</label>
                  <select
                    value={workMode}
                    onChange={(e) => setWorkMode(e.target.value)}
                    className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-sm text-white focus:outline-none focus:border-[#E24A1A]"
                  >
                    <option value="Not specified">Not specified</option>
                    <option value="Hybrid">Hybrid</option>
                    <option value="Remote">Remote</option>
                    <option value="On-site">On-site</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#D4D4D8] mb-1.5">Experience</label>
                  <input
                    type="text"
                    value={experienceRequired}
                    onChange={(e) => setExperienceRequired(e.target.value)}
                    placeholder="e.g. 5–8 yrs"
                    className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-sm text-white focus:outline-none focus:border-[#E24A1A]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#D4D4D8] mb-1.5">Salary (if stated)</label>
                  <input
                    type="text"
                    value={salaryInfo}
                    onChange={(e) => setSalaryInfo(e.target.value)}
                    placeholder="e.g. 12–16 LPA"
                    className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-sm text-white focus:outline-none focus:border-[#E24A1A]"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-[#D4D4D8] mb-1.5">Job Description / Requirements</label>
                <textarea
                  rows={5}
                  value={descriptionText}
                  onChange={(e) => setDescriptionText(e.target.value)}
                  placeholder="Paste the job responsibilities, tools, and requirements here for accurate Gemini matching..."
                  className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-sm text-white placeholder:text-[#52525B] focus:outline-none focus:border-[#E24A1A]"
                />
              </div>

              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-2 rounded-lg border border-[#27272A] text-xs font-medium text-[#D4D4D8] hover:text-white cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 rounded-lg bg-[#E24A1A] hover:bg-[#c83f15] disabled:opacity-60 text-white text-xs font-medium cursor-pointer"
                >
                  {submitting ? 'Saving & Matching...' : 'Save & Analyze Match'}
                </button>
              </div>
            </form>
          ) : (
            <form onSubmit={handleEmailIngest} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-[#D4D4D8] mb-1.5">Alert Source</label>
                <select
                  value={platformHint}
                  onChange={(e) => setPlatformHint(e.target.value)}
                  className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-sm text-white focus:outline-none focus:border-[#E24A1A]"
                >
                  <option value="auto">Auto-Detect (LinkedIn / Naukri / Career Alert)</option>
                  <option value="LinkedIn Job Alert">LinkedIn Job Alert Email</option>
                  <option value="Naukri.com Job Alert">Naukri.com Job Alert Email</option>
                  <option value="Company Career Alert">Company Career Page Alert</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-[#D4D4D8] mb-1.5">
                  Paste LinkedIn or Naukri.com Job Alert Email (Plain Text or HTML) *
                </label>
                <textarea
                  rows={7}
                  required
                  value={rawEmail}
                  onChange={(e) => setRawEmail(e.target.value)}
                  placeholder="Paste the forwarded LinkedIn or Naukri job alert email containing job titles, companies, experience, salary, location, and official job URLs..."
                  className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-sm text-white placeholder:text-[#52525B] focus:outline-none focus:border-[#E24A1A] font-mono"
                />
              </div>

              {importReport && (
                <div className="rounded-lg border border-[#23252A] bg-[#09090B] p-4 space-y-2.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-zinc-200 font-medium">
                    <span>Source: {importReport.detectedPlatform}</span>
                    <span className="font-mono">
                      Parsed {importReport.parsed} · Imported {importReport.inserted} · Duplicates {importReport.duplicates}
                      {importReport.locationExcluded ? ` · Non-India skipped ${importReport.locationExcluded}` : ''}
                      {importReport.expired ? ` · Expired ${importReport.expired}` : ''}
                    </span>
                  </div>
                  {importReport.parseErrors.length > 0 && (
                    <div className="text-amber-300 space-y-0.5">
                      <p className="font-medium">Parse Notes / Warnings:</p>
                      {importReport.parseErrors.map((errLine, idx) => (
                        <p key={idx}>· {errLine}</p>
                      ))}
                    </div>
                  )}
                  {importReport.matchingResults.length > 0 && (
                    <div className="divide-y divide-[#1D1F24] border-t border-[#1D1F24] pt-2">
                      {importReport.matchingResults.map((m) => (
                        <div key={m.id} className="py-1.5 flex items-center justify-between gap-3">
                          <div className="min-w-0">
                            <p className="text-white truncate">{m.title} — {m.company_name}</p>
                            <p className="text-[#71717A] truncate">
                              {m.source_name} · {m.region_bucket}
                              {m.aiError ? ` · ${m.aiError}` : ''}
                            </p>
                          </div>
                          <span className={`font-mono shrink-0 ${m.match_score !== null ? 'text-[#FFD985]' : 'text-[#71717A]'}`}>
                            {m.match_score !== null ? `${m.match_score}% (${m.status})` : 'Unscored'}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className="flex items-center justify-end gap-3 pt-2">
                {importReport ? (
                  <button
                    type="button"
                    onClick={() =>
                      onAdded(
                        `Imported ${importReport.inserted} job(s) from ${importReport.detectedPlatform} (${importReport.duplicates} duplicate(s) skipped).`,
                      )
                    }
                    className="px-4 py-2 rounded-lg bg-[#E24A1A] hover:bg-[#c83f15] text-white text-xs font-medium cursor-pointer"
                  >
                    Done &amp; Refresh Dashboard
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={onClose}
                    className="px-4 py-2 rounded-lg border border-[#27272A] text-xs font-medium text-[#D4D4D8] hover:text-white cursor-pointer"
                  >
                    Cancel
                  </button>
                )}
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 rounded-lg border border-[#2F323A] bg-[#181A1F] hover:bg-[#22252C] disabled:opacity-60 text-white text-xs font-medium cursor-pointer"
                >
                  {submitting ? 'Ingesting & Matching...' : importReport ? 'Import Another Email' : 'Extract & Match Jobs'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
