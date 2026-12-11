import { GoogleGenAI, Type } from '@google/genai';
import type { ProfileRecord } from './db.ts';

export const AI_MODEL_NAME = 'gemini-4-hydrogen';

function resolveGeminiApiKey(): string | undefined {
  const dedicatedKey = process.env.JOB_ASSISTANT_GEMINI_KEY?.trim();
  if (dedicatedKey) return dedicatedKey;
  const fallbackKey = process.env.GEMINI_API_KEY?.trim();
  return fallbackKey || undefined;
}

export function isGeminiConfigured(): boolean {
  return Boolean(resolveGeminiApiKey());
}

function getClient(): GoogleGenAI {
  const apiKey = resolveGeminiApiKey();
  if (!apiKey) {
    throw new Error('JOB_ASSISTANT_GEMINI_KEY or GEMINI_API_KEY is not configured in server environment secrets.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function formatGeminiError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string } };
    if (parsed?.error?.message) return parsed.error.message;
  } catch {
    // not JSON
  }
  return raw;
}

async function generateWithRetry<T>(fn: () => Promise<T>, maxAttempts = 3): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isTransient =
        msg.includes('503') ||
        msg.includes('500') ||
        msg.includes('502') ||
        msg.includes('UNAVAILABLE') ||
        msg.includes('ECONNRESET') ||
        msg.includes('fetch failed');
      if (!isTransient || attempt === maxAttempts) {
        throw new Error(formatGeminiError(err));
      }
      await new Promise((r) => setTimeout(r, 900 * attempt));
    }
  }
  throw new Error(formatGeminiError(lastError));
}

export interface JobMatchAnalysis {
  matchScore: number;
  isRelevant: boolean;
  regionBucket: 'India' | 'International Remote (India Eligible)' | 'Outside India / Restricted';
  experienceRequired: string;
  matchingSkills: string[];
  missingOrPreferredSkills: string[];
  experienceSuitability: string;
  responsibilities: string[];
  location: string;
  workMode: string;
  salaryInfo: string;
  recommendedResume: string;
  rationale: string;
}

export interface JobInputForAi {
  title: string;
  companyName: string;
  location: string;
  workMode: string;
  salaryInfo: string;
  experienceRequired?: string;
  sourceName: string;
  descriptionText: string;
}

function formatProfileContext(profile: ProfileRecord): string {
  return [
    `Candidate Name: ${profile.full_name}`,
    `Headline: ${profile.headline}`,
    `Base Location: ${profile.location} (India)`,
    `Portfolio URL: ${profile.portfolio_url}`,
    `LinkedIn: ${profile.linkedin_url}`,
    `Behance: ${profile.behance_url}`,
    `Verified Years of Design Experience: ${profile.years_experience}+ years (Oct 2016 - Present)`,
    `Target Roles: ${profile.target_roles.join(', ')}`,
    `Verified Skills: ${profile.skills.join(', ')}`,
    `Verified Tools: ${profile.tools.join(', ')}`,
    `Preferred Locations: ${profile.preferred_locations.join(', ')}`,
    `Preferred Work Modes: ${profile.work_modes.join(', ')}`,
    `Salary Expectation Note: ${profile.salary_expectation}`,
    `Available Resume Versions:\n${profile.resume_versions.map((r) => `- ${r.name}: ${r.focus}`).join('\n')}`,
    `Verified Employment History:\n${profile.experience_summary}`,
    `Verified Education:\n${profile.education_summary}`,
  ].join('\n');
}

export async function analyzeJobWithGemini(job: JobInputForAi, profile: ProfileRecord): Promise<JobMatchAnalysis> {
  const ai = getClient();
  const prompt = [
    'Analyze this job posting strictly against the candidate profile below.',
    '',
    '=== VERIFIED CANDIDATE PROFILE ===',
    formatProfileContext(profile),
    '',
    '=== JOB POSTING ===',
    `Title: ${job.title}`,
    `Company: ${job.companyName}`,
    `Source: ${job.sourceName}`,
    `Reported Location: ${job.location || 'Not specified'}`,
    `Reported Work Mode: ${job.workMode || 'Not specified'}`,
    `Reported Salary: ${job.salaryInfo || 'Not specified'}`,
    `Reported Experience: ${job.experienceRequired || 'Not specified'}`,
    `Description:\n${(job.descriptionText || '').slice(0, 14000)}`,
  ].join('\n');

  const response = await generateWithRetry(() =>
    ai.models.generateContent({
      model: AI_MODEL_NAME,
      contents: prompt,
      config: {
        systemInstruction: [
          'You are a precise career matching analyst for Pratik Hajgude, a multidisciplinary designer based in India with 8+ years experience.',
          'Target roles: Graphic Designer, Creative Designer, Visual Designer, UI/UX Designer, Presentation Designer, PowerPoint Designer.',
          'Location preference rules:',
          '- Primary location is India (any Indian city or India Remote/Hybrid/On-site) -> classify regionBucket as "India".',
          '- International Remote jobs are acceptable ONLY if the posting explicitly allows applicants based in India (e.g. Worldwide, Global, Anywhere, APAC/India Remote) -> classify regionBucket as "International Remote (India Eligible)".',
          '- International jobs restricted to US-only, UK-only, EU-only, Canada-only, EMEA-only, or non-India on-site -> classify regionBucket as "Outside India / Restricted", set isRelevant to false, and score below 35.',
          'Relevance rules:',
          '- If the job is outside the target creative/graphic/visual/UI-UX/presentation/PowerPoint design disciplines (e.g., Software Engineer, Sales, HR, Data Entry), set isRelevant to false and score below 30.',
          '- NEVER invent skills, degrees, certifications, metrics, employers, or qualifications not present in the Verified Candidate Profile.',
          '- If salary or experience requirement is omitted in the job posting, return "Not specified".',
          '- Choose recommendedResume strictly from the provided Available Resume Versions.',
        ].join('\n'),
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            matchScore: {
              type: Type.INTEGER,
              description: 'Integer match score from 0 to 100 prioritizing role relevance, verified skills, India or India-eligible remote fit, and experience alignment.',
            },
            isRelevant: {
              type: Type.BOOLEAN,
              description: 'True only if the role fits the target design disciplines AND is located in India or explicitly accepts India-based remote applicants.',
            },
            regionBucket: {
              type: Type.STRING,
              description: 'Must be exactly one of: "India", "International Remote (India Eligible)", or "Outside India / Restricted".',
            },
            experienceRequired: {
              type: Type.STRING,
              description: 'Experience range stated in the job posting (e.g. "3-6 years"), or "Not specified".',
            },
            matchingSkills: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
              description: 'Candidate verified skills and tools directly relevant to this role.',
            },
            missingOrPreferredSkills: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
              description: 'Skills or requirements mentioned in the job post that are missing or only partially evidenced in the profile.',
            },
            experienceSuitability: {
              type: Type.STRING,
              description: 'Concise assessment comparing required experience vs verified 8+ years design experience.',
            },
            responsibilities: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
              description: '3 to 6 concise core responsibilities extracted from the job description.',
            },
            location: {
              type: Type.STRING,
              description: 'Job city/country/region extracted from the posting.',
            },
            workMode: {
              type: Type.STRING,
              description: 'Remote, Hybrid, On-site, or Not specified.',
            },
            salaryInfo: {
              type: Type.STRING,
              description: 'Explicit salary/compensation range if provided in the posting, otherwise "Not specified".',
            },
            recommendedResume: {
              type: Type.STRING,
              description: 'Exact name of the best-suited resume version from Available Resume Versions.',
            },
            rationale: {
              type: Type.STRING,
              description: 'Two-sentence factual summary explaining the match score, regional eligibility, and role suitability.',
            },
          },
          required: [
            'matchScore',
            'isRelevant',
            'regionBucket',
            'experienceRequired',
            'matchingSkills',
            'missingOrPreferredSkills',
            'experienceSuitability',
            'responsibilities',
            'location',
            'workMode',
            'salaryInfo',
            'recommendedResume',
            'rationale',
          ],
        },
      },
    }),
  );

  const parsed = JSON.parse((response.text ?? '{}').trim()) as Partial<JobMatchAnalysis>;
  const clampedScore = Math.max(0, Math.min(100, Math.round(Number(parsed.matchScore ?? 0))));
  const rawBucket = String(parsed.regionBucket || '');
  const regionBucket: JobMatchAnalysis['regionBucket'] =
    rawBucket === 'India' || rawBucket === 'International Remote (India Eligible)' || rawBucket === 'Outside India / Restricted'
      ? rawBucket
      : 'Outside India / Restricted';
  return {
    matchScore: clampedScore,
    isRelevant: Boolean(parsed.isRelevant),
    regionBucket,
    experienceRequired: String(parsed.experienceRequired || job.experienceRequired || 'Not specified'),
    matchingSkills: Array.isArray(parsed.matchingSkills) ? parsed.matchingSkills.map(String).slice(0, 12) : [],
    missingOrPreferredSkills: Array.isArray(parsed.missingOrPreferredSkills)
      ? parsed.missingOrPreferredSkills.map(String).slice(0, 10)
      : [],
    experienceSuitability: String(parsed.experienceSuitability || 'Profile review pending.'),
    responsibilities: Array.isArray(parsed.responsibilities) ? parsed.responsibilities.map(String).slice(0, 8) : [],
    location: String(parsed.location || job.location || 'Not specified'),
    workMode: String(parsed.workMode || job.workMode || 'Not specified'),
    salaryInfo: String(parsed.salaryInfo || job.salaryInfo || 'Not specified'),
    recommendedResume: String(parsed.recommendedResume || profile.resume_versions[0]?.name || 'ATS Plain-Text Standard Resume'),
    rationale: String(parsed.rationale || ''),
  };
}

export interface PreparedFormField {
  fieldName: string;
  fieldValue: string;
  sourceBasis: string;
}

export interface MissingInfoItem {
  fieldKey: string;
  question: string;
  reason: string;
  ownerResponse: string;
}

export interface ApplicationPrepPackage {
  recommendedResume: string;
  resumeRationale: string;
  coverLetter: string;
  screeningAnswers: Array<{ question: string; answer: string }>;
  preparedFields: PreparedFormField[];
  missingInfo: MissingInfoItem[];
}

export function buildVerifiedApplicationFields(
  profile: ProfileRecord,
  recommendedResume: string,
): PreparedFormField[] {
  const fields: PreparedFormField[] = [
    { fieldName: 'Full Name', fieldValue: profile.full_name, sourceBasis: 'Verified PRARTS Profile' },
    { fieldName: 'Email Address', fieldValue: profile.email, sourceBasis: 'Verified PRARTS Profile' },
    { fieldName: 'Phone Number', fieldValue: profile.phone, sourceBasis: 'Verified PRARTS Profile' },
    { fieldName: 'Current Location', fieldValue: profile.location, sourceBasis: 'Verified PRARTS Profile' },
    { fieldName: 'Portfolio Website', fieldValue: profile.portfolio_url, sourceBasis: 'Verified PRARTS Profile' },
    { fieldName: 'LinkedIn Profile', fieldValue: profile.linkedin_url, sourceBasis: 'Verified PRARTS Profile' },
    { fieldName: 'Behance Portfolio', fieldValue: profile.behance_url, sourceBasis: 'Verified PRARTS Profile' },
    {
      fieldName: 'Total Design Experience',
      fieldValue: `${profile.years_experience}+ years (Oct 2016 - Present)`,
      sourceBasis: 'Verified Resume History',
    },
    {
      fieldName: 'Current Employer & Role',
      fieldValue: 'Creative Designer at Chittlesoft Solutions, Pune (Mar 2025 - Present)',
      sourceBasis: 'Verified Resume History',
    },
    {
      fieldName: 'Preferred Work Modes',
      fieldValue: profile.work_modes.join(', '),
      sourceBasis: 'Verified Settings',
    },
    {
      fieldName: 'Selected Resume Version',
      fieldValue: recommendedResume || profile.resume_versions[0]?.name || 'ATS Plain-Text Standard Resume',
      sourceBasis: 'Verified Resume Library',
    },
  ];
  const salaryLower = (profile.salary_expectation || '').toLowerCase();
  if (profile.salary_expectation && !salaryLower.includes('open to discussion') && !salaryLower.includes('update in settings')) {
    fields.push({
      fieldName: 'Salary Expectation',
      fieldValue: profile.salary_expectation,
      sourceBasis: 'Verified Settings',
    });
  }
  return fields;
}

export function detectBaselineMissingInfo(profile: ProfileRecord, job: JobInputForAi): MissingInfoItem[] {
  const missing: MissingInfoItem[] = [];
  const salaryLower = (profile.salary_expectation || '').toLowerCase();
  if (!profile.salary_expectation || salaryLower.includes('open to discussion') || salaryLower.includes('update in settings')) {
    missing.push({
      fieldKey: 'expected_ctc',
      question: 'What is your expected compensation / CTC for this application?',
      reason: 'Salary expectation in Settings is currently set to "Open to discussion" without a figure.',
      ownerResponse: '',
    });
  }
  missing.push({
    fieldKey: 'notice_period',
    question: 'What is your current notice period or earliest joining availability?',
    reason: 'Notice period is not stored in your verified resume profile and is commonly required on application portals.',
    ownerResponse: '',
  });
  const descLower = `${job.location} ${job.workMode} ${job.descriptionText}`.toLowerCase();
  if (descLower.includes('current ctc') || descLower.includes('current salary')) {
    missing.push({
      fieldKey: 'current_ctc',
      question: 'What is your current CTC / salary?',
      reason: 'The job posting mentions current compensation, which is not stored in your profile.',
      ownerResponse: '',
    });
  }
  if (
    (descLower.includes('on-site') || descLower.includes('onsite') || descLower.includes('hybrid')) &&
    job.location &&
    !job.location.toLowerCase().includes('solapur') &&
    !job.location.toLowerCase().includes('remote')
  ) {
    missing.push({
      fieldKey: 'relocation_availability',
      question: `Confirm your relocation or hybrid commute availability for ${job.location}.`,
      reason: `Your base location is ${profile.location}, and this posting specifies ${job.location}.`,
      ownerResponse: '',
    });
  }
  return missing;
}

export async function prepareApplicationWithGemini(
  job: JobInputForAi,
  profile: ProfileRecord,
  customQuestions: string[],
): Promise<ApplicationPrepPackage> {
  const ai = getClient();
  const questionsBlock =
    customQuestions.length > 0
      ? customQuestions.map((q, i) => `${i + 1}. ${q}`).join('\n')
      : [
          '1. How many years of professional design experience do you have, and what are your primary tools?',
          '2. Which projects from your portfolio best demonstrate fit for this role?',
          '3. What is your current location, preferred work mode, and portfolio link?',
          '4. Why are you interested in joining this team?',
        ].join('\n');

  const prompt = [
    'Prepare an approval-ready application package for the owner to review BEFORE submitting.',
    '',
    '=== VERIFIED CANDIDATE PROFILE ===',
    formatProfileContext(profile),
    '',
    '=== TARGET JOB ===',
    `Title: ${job.title}`,
    `Company: ${job.companyName}`,
    `Location: ${job.location || 'Not specified'} (${job.workMode || 'Not specified'})`,
    `Description:\n${(job.descriptionText || '').slice(0, 12000)}`,
    '',
    '=== SCREENING QUESTIONS TO PREPARE ===',
    questionsBlock,
  ].join('\n');

  const response = await generateWithRetry(() =>
    ai.models.generateContent({
      model: AI_MODEL_NAME,
      contents: prompt,
      config: {
        systemInstruction: [
          'You are drafting an honest, grounded job application package for Pratik Hajgude.',
          'Strictly use ONLY verified employers, roles, tools, portfolio URLs, education, and facts present in the Verified Candidate Profile.',
          'NEVER invent metrics, awards, degrees, employers, notice period days, current CTC, expected CTC numbers, or unverified skills.',
          'If a question or portal application requires details not stored in the profile (e.g., exact notice period, current CTC, specific expected CTC if set to Open to discussion, relocation date, or additional files), list them in missingInfo instead of guessing, and write "[Confirm before submitting: ...]" inside that screening answer.',
          'Write a concise, natural, human cover letter (around 180-250 words) without clichés.',
        ].join('\n'),
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            recommendedResume: {
              type: Type.STRING,
              description: 'Exact name of the recommended resume version from Available Resume Versions.',
            },
            resumeRationale: {
              type: Type.STRING,
              description: 'Short explanation of why this resume version fits this specific job.',
            },
            coverLetter: {
              type: Type.STRING,
              description: 'Tailored, plain-language cover letter grounded strictly in verified experience and portfolio facts.',
            },
            screeningAnswers: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  question: { type: Type.STRING },
                  answer: { type: Type.STRING },
                },
                required: ['question', 'answer'],
              },
            },
            missingInfo: {
              type: Type.ARRAY,
              description: 'List of unverified personal details or portal questions the owner must confirm or provide.',
              items: {
                type: Type.OBJECT,
                properties: {
                  fieldKey: { type: Type.STRING },
                  question: { type: Type.STRING },
                  reason: { type: Type.STRING },
                },
                required: ['fieldKey', 'question', 'reason'],
              },
            },
          },
          required: ['recommendedResume', 'resumeRationale', 'coverLetter', 'screeningAnswers', 'missingInfo'],
        },
      },
    }),
  );

  const parsed = JSON.parse((response.text ?? '{}').trim()) as Partial<ApplicationPrepPackage>;
  const recommendedResume = String(
    parsed.recommendedResume || profile.resume_versions[0]?.name || 'ATS Plain-Text Standard Resume',
  );
  const verifiedFields = buildVerifiedApplicationFields(profile, recommendedResume);
  const baselineMissing = detectBaselineMissingInfo(profile, job);
  const aiMissing: MissingInfoItem[] = Array.isArray(parsed.missingInfo)
    ? parsed.missingInfo
        .map((m) => ({
          fieldKey: String(m.fieldKey || 'additional_info').slice(0, 60),
          question: String(m.question || '').trim(),
          reason: String(m.reason || '').trim(),
          ownerResponse: '',
        }))
        .filter((m) => m.question.length > 0)
    : [];

  // Deduplicate missing info items by fieldKey
  const mergedMissingMap = new Map<string, MissingInfoItem>();
  for (const item of [...baselineMissing, ...aiMissing]) {
    const key = item.fieldKey.toLowerCase();
    if (!mergedMissingMap.has(key)) {
      mergedMissingMap.set(key, item);
    }
  }

  return {
    recommendedResume,
    resumeRationale: String(parsed.resumeRationale || ''),
    coverLetter: String(parsed.coverLetter || ''),
    screeningAnswers: Array.isArray(parsed.screeningAnswers)
      ? parsed.screeningAnswers.map((qa) => ({
          question: String(qa.question || ''),
          answer: String(qa.answer || ''),
        }))
      : [],
    preparedFields: verifiedFields,
    missingInfo: [...mergedMissingMap.values()].slice(0, 8),
  };
}
