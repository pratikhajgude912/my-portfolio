import React, { useState } from 'react';
import { X, Link as LinkIcon, Mail, Search } from 'lucide-react';
import { apiRequest } from '../api.ts';

interface AddJobModalProps {
  token: string;
  onClose: () => void;
  onAdded: (message: string) => void;
  onUnauthorized: () => void;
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
  const [expiresAt, setExpiresAt] = useState('');
  const [descriptionText, setDescriptionText] = useState('');
  const [inspectNotice, setInspectNotice] = useState('');
  const [inspecting, setInspecting] = useState(false);

  // Email alert fields
  const [platformHint, setPlatformHint] = useState('LinkedIn Job Alert');
  const [rawEmail, setRawEmail] = useState('');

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

      setJobUrl(data.canonicalUrl || jobUrl);
      if (data.extracted.title && !title) setTitle(data.extracted.title);
      if (data.extracted.companyName && !companyName) setCompanyName(data.extracted.companyName);
      if (data.extracted.location && !location) setLocation(data.extracted.location);
      if (data.extracted.workMode) setWorkMode(data.extracted.workMode);
      if (data.extracted.salaryInfo && !salaryInfo) setSalaryInfo(data.extracted.salaryInfo);
      if (data.extracted.expiresAt && !expiresAt) setExpiresAt(data.extracted.expiresAt.slice(0, 10));
      if (data.extracted.descriptionText && !descriptionText) setDescriptionText(data.extracted.descriptionText);
      setInspectNotice(data.fetchNotice);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to inspect URL.');
    } finally {
      setInspecting(false);
    }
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
    setSubmitting(true);
    try {
      const res = await apiRequest<{
        parsed: number;
        inserted: number;
        duplicates: number;
        expired: number;
        aiNotice?: string;
      }>('/ingest/email-alert', {
        method: 'POST',
        token,
        body: { rawEmail, platform: platformHint },
        onUnauthorized,
      });
      const msg = `Parsed ${res.parsed} job URL(s): ${res.inserted} added, ${res.duplicates} duplicate(s) skipped${
        res.expired ? `, ${res.expired} expired skipped` : ''
      }${res.aiNotice ? ` (${res.aiNotice})` : ''}.`;
      onAdded(msg);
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
              Ingest via official URL or forwarded LinkedIn / Naukri alert email text. No scraping or account credentials stored.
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
            Job Alert Email Parser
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
                    placeholder="https://company.com/careers/graphic-designer"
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

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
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
                  <option value="LinkedIn Job Alert">LinkedIn Job Alert Email</option>
                  <option value="Naukri Job Alert">Naukri Job Alert Email</option>
                  <option value="Company Career Alert">Company Career Page Alert</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-[#D4D4D8] mb-1.5">
                  Paste Forwarded Job Alert Email Content *
                </label>
                <textarea
                  rows={8}
                  required
                  value={rawEmail}
                  onChange={(e) => setRawEmail(e.target.value)}
                  placeholder="Paste the LinkedIn or Naukri job alert email text containing job titles, companies, and official job links..."
                  className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-sm text-white placeholder:text-[#52525B] focus:outline-none focus:border-[#E24A1A] font-mono"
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
                  {submitting ? 'Ingesting & Matching...' : 'Extract & Match Jobs'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
