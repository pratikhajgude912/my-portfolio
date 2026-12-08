import { GoogleGenAI, Type } from '@google/genai';
import type { ProfileRecord } from './db.ts';

export const AI_MODEL_NAME = 'gemini-4-hydrogen';

export function isGeminiConfigured(): boolean {
  return Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0);
}

function getClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in server environment secrets.');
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

async function generateWithRetry<T>(fn: () => Promise<T>, maxAttempts = 2): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isTransient = msg.includes('503') || msg.includes('UNAVAILABLE');
      if (!isTransient || attempt === maxAttempts) {
        throw new Error(formatGeminiError(err));
      }
      await new Promise((r) => setTimeout(r, 900));
    }
  }
  throw new Error(formatGeminiError(lastError));
}

export interface JobMatchAnalysis {
  matchScore: number;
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
  sourceName: string;
  descriptionText: string;
}

function formatProfileContext(profile: ProfileRecord): string {
  return [
    `Candidate Name: ${profile.full_name}`,
    `Headline: ${profile.headline}`,
    `Location: ${profile.location}`,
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
    `Description:\n${(job.descriptionText || '').slice(0, 14000)}`,
  ].join('\n');

  const response = await generateWithRetry(() =>
    ai.models.generateContent({
      model: AI_MODEL_NAME,
      contents: prompt,
      config: {
        systemInstruction:
          'You are a precise career matching analyst for a multidisciplinary creative, visual, graphic, UI/UX, and presentation designer. Evaluate strictly against the verified candidate profile. NEVER invent skills, degrees, certifications, metrics, employers, or qualifications not present in the profile. If salary is omitted in the job posting, return "Not specified". Choose recommendedResume strictly from the provided Available Resume Versions.',
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            matchScore: {
              type: Type.INTEGER,
              description: 'Integer match score from 0 to 100 evaluating fit against target roles, verified skills, tools, and experience.',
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
              description: 'Concise assessment of seniority, years of experience (8+ years verified), and role alignment.',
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
              description: 'Two-sentence factual summary explaining the match score and suitability.',
            },
          },
          required: [
            'matchScore',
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
  return {
    matchScore: clampedScore,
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

export interface ApplicationPrepPackage {
  recommendedResume: string;
  resumeRationale: string;
  coverLetter: string;
  screeningAnswers: Array<{ question: string; answer: string }>;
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
    'Prepare an application package for the owner to review BEFORE submitting.',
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
        systemInstruction:
          'You are drafting an honest, grounded job application package for Pratik Hajgude. Strictly use ONLY verified employers, roles, tools, portfolio URLs, education, and facts present in the Verified Candidate Profile. NEVER invent metrics, awards, degrees, employers, or skills not present in the profile. If a screening question asks for information not stored in the profile (such as exact current CTC or exact notice period days), clearly write "[Confirm before submitting: ...]" instead of fabricating a figure. Write a concise, natural, human cover letter (around 180-250 words) without corporate clichés.',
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
          },
          required: ['recommendedResume', 'resumeRationale', 'coverLetter', 'screeningAnswers'],
        },
      },
    }),
  );

  const parsed = JSON.parse((response.text ?? '{}').trim()) as Partial<ApplicationPrepPackage>;
  return {
    recommendedResume: String(parsed.recommendedResume || profile.resume_versions[0]?.name || 'ATS Plain-Text Standard Resume'),
    resumeRationale: String(parsed.resumeRationale || ''),
    coverLetter: String(parsed.coverLetter || ''),
    screeningAnswers: Array.isArray(parsed.screeningAnswers)
      ? parsed.screeningAnswers.map((qa) => ({
          question: String(qa.question || ''),
          answer: String(qa.answer || ''),
        }))
      : [],
  };
}
