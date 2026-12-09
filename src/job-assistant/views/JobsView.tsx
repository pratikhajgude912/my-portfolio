import React, { useEffect, useMemo, useState } from 'react';
import {
  Bookmark,
  CheckCircle2,
  ExternalLink,
  Plus,
  Sparkles,
  Trash2,
  Clock,
  Copy,
  Save,
  XCircle,
  AlertTriangle,
} from 'lucide-react';
import { apiRequest, safeExternalUrl } from '../api.ts';
import { StatusText } from '../components/StatusBadge.tsx';
import type {
  ApplicationItem,
  DashboardSection,
  JobItem,
  MissingInfoItem,
  PreparedFormField,
  ProfileData,
} from '../types.ts';

interface JobsViewProps {
  mode: 'matched' | 'approvals' | 'saved';
  token: string;
  jobs: JobItem[];
  applications?: ApplicationItem[];
  profile?: ProfileData | null;
  initialSelectedJobId?: number | null;
  loading: boolean;
  onRefresh: () => Promise<void>;
  onOpenAddModal: () => void;
  onNavigate: (sec: DashboardSection) => void;
  onNotify: (msg: string, isError?: boolean) => void;
  onUnauthorized: () => void;
}

export function JobsView({
  mode,
  token,
  jobs,
  applications = [],
  profile = null,
  initialSelectedJobId = null,
  loading,
  onRefresh,
  onOpenAddModal,
  onNavigate,
  onNotify,
  onUnauthorized,
}: JobsViewProps) {
  const [search, setSearch] = useState('');
  const [minScore, setMinScore] = useState<number>(0);
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [sourceFilter, setSourceFilter] = useState<string>('ALL');
  const [regionFilter, setRegionFilter] = useState<string>('ALL');
  const [matchedTab, setMatchedTab] = useState<'scored' | 'unscored'>('scored');
  const [selectedId, setSelectedId] = useState<number | null>(initialSelectedJobId);
  const [busyId, setBusyId] = useState<number | null>(null);

  // Pre-approval draft editing state (for Pending Approvals)
  const [draftResume, setDraftResume] = useState('');
  const [draftCoverLetter, setDraftCoverLetter] = useState('');
  const [draftScreeningQa, setDraftScreeningQa] = useState<Array<{ question: string; answer: string }>>([]);
  const [draftPreparedFields, setDraftPreparedFields] = useState<PreparedFormField[]>([]);
  const [draftMissingInfo, setDraftMissingInfo] = useState<MissingInfoItem[]>([]);
  const [draftNotes, setDraftNotes] = useState('');
  const [customQuestionsInput, setCustomQuestionsInput] = useState('');
  const [rejectReason, setRejectReason] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    if (initialSelectedJobId) {
      setSelectedId(initialSelectedJobId);
    }
  }, [initialSelectedJobId]);

  const scoredCount = useMemo(
    () => jobs.filter((j) => j.match_score !== null).length,
    [jobs],
  );
  const unscoredCount = useMemo(
    () => jobs.filter((j) => j.match_score === null).length,
    [jobs],
  );

  const filtered = useMemo(() => {
    return jobs.filter((j) => {
      if (mode === 'approvals' && j.status !== 'Awaiting Approval') return false;
      if (mode === 'saved' && !j.is_saved) return false;
      if (mode === 'matched') {
        if (matchedTab === 'scored' && j.match_score === null) return false;
        if (matchedTab === 'unscored' && j.match_score !== null) return false;
        if (statusFilter !== 'ALL' && j.status !== statusFilter) return false;
      }
      if (sourceFilter !== 'ALL' && j.source_category !== sourceFilter) return false;
      if (regionFilter !== 'ALL' && j.region_bucket !== regionFilter) return false;
      if (minScore > 0 && (j.match_score === null || j.match_score < minScore)) return false;
      if (search.trim()) {
        const q = search.trim().toLowerCase();
        const hay = `${j.title} ${j.company_name} ${j.location} ${j.source_name} ${j.source_category} ${j.region_bucket}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [jobs, mode, matchedTab, statusFilter, sourceFilter, regionFilter, minScore, search]);

  const selectedJob = useMemo(() => {
    if (filtered.length === 0) return null;
    return filtered.find((j) => j.id === selectedId) || filtered[0];
  }, [filtered, selectedId]);

  const linkedApp = useMemo(() => {
    if (!selectedJob) return null;
    return applications.find((a) => a.job_id === selectedJob.id) || null;
  }, [applications, selectedJob]);

  useEffect(() => {
    if (!selectedJob) return;
    setDraftResume(
      linkedApp?.resume_version ||
        selectedJob.recommended_resume ||
        profile?.resume_versions[0]?.name ||
        '',
    );
    setDraftCoverLetter(linkedApp?.cover_letter || '');
    setDraftScreeningQa(linkedApp?.screening_qa || []);
    setDraftPreparedFields(linkedApp?.prepared_fields || []);
    setDraftMissingInfo(linkedApp?.missing_info || []);
    setDraftNotes(linkedApp?.notes || '');
    setRejectReason('');
    setCustomQuestionsInput('');
  }, [selectedJob, linkedApp, profile]);

  const heading =
    mode === 'approvals'
      ? 'Pending Approvals'
      : mode === 'saved'
        ? 'Saved Jobs'
        : matchedTab === 'unscored'
          ? 'Unscored Imports (Pending AI Evaluation)'
          : 'Matched Jobs';
  const subtext =
    mode === 'approvals'
      ? 'High-match vacancies (>= 90% threshold or queued) with pre-drafted verified packages. Review, edit, supply any missing details, or reject before manual submission.'
      : mode === 'saved'
        ? 'Shortlisted design roles saved for closer review.'
        : matchedTab === 'unscored'
          ? 'Imported vacancies awaiting Gemini AI analysis. These are kept separate until scored.'
          : 'AI-evaluated vacancies prioritized by relevance, match score, and source priority (LinkedIn & Naukri first).';

  async function copyValue(key: string, val: string) {
    if (!val) return;
    try {
      await navigator.clipboard.writeText(val);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      onNotify('Clipboard copy was blocked by the browser.', true);
    }
  }

  async function handleAnalyze(job: JobItem) {
    setBusyId(job.id);
    try {
      const res = await apiRequest<{ autoPrepared?: boolean; threshold?: number }>(`/jobs/${job.id}/analyze`, {
        method: 'POST',
        token,
        onUnauthorized,
      });
      await onRefresh();
      onNotify(
        res.autoPrepared
          ? `Updated AI score for "${job.title}" and prepared draft package in Pending Approvals.`
          : `Updated Gemini AI match score for "${job.title}".`,
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'AI analysis failed.', true);
    } finally {
      setBusyId(null);
    }
  }

  async function handlePrepareDraft(job: JobItem) {
    setBusyId(job.id);
    try {
      const questions = customQuestionsInput
        .split('\n')
        .map((q) => q.trim())
        .filter(Boolean);
      await apiRequest(`/jobs/${job.id}/prepare`, {
        method: 'POST',
        token,
        body: { questions },
        onUnauthorized,
      });
      await onRefresh();
      setCustomQuestionsInput('');
      onNotify(`Prepared verified draft application package for "${job.title}".`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Application preparation failed.', true);
    } finally {
      setBusyId(null);
    }
  }

  async function handleSaveDraft(job: JobItem) {
    setBusyId(job.id);
    try {
      await apiRequest(`/approvals/${job.id}`, {
        method: 'PATCH',
        token,
        body: {
          resume_version: draftResume,
          cover_letter: draftCoverLetter,
          screening_qa: draftScreeningQa,
          prepared_fields: draftPreparedFields,
          missing_info: draftMissingInfo,
          notes: draftNotes,
        },
        onUnauthorized,
      });
      await onRefresh();
      onNotify(`Saved pre-approval draft edits for "${job.title}".`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not save draft edits.', true);
    } finally {
      setBusyId(null);
    }
  }

  async function handleApprove(job: JobItem) {
    setBusyId(job.id);
    try {
      const payload =
        mode === 'approvals'
          ? {
              prepareWithAi: true,
              resume_version: draftResume || undefined,
              cover_letter: draftCoverLetter || undefined,
              screening_qa: draftScreeningQa.length > 0 ? draftScreeningQa : undefined,
              prepared_fields: draftPreparedFields.length > 0 ? draftPreparedFields : undefined,
              missing_info: draftMissingInfo.length > 0 ? draftMissingInfo : undefined,
            }
          : { prepareWithAi: true };

      const res = await apiRequest<{ prepError?: string }>(`/jobs/${job.id}/approve`, {
        method: 'POST',
        token,
        body: payload,
        onUnauthorized,
      });
      await onRefresh();
      onNotify(
        res.prepError
          ? `Approved "${job.title}". Note: ${res.prepError}`
          : `Approved "${job.title}" — ready for manual review & submission in Applications.`,
      );
      onNavigate('applications');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Approval failed.', true);
    } finally {
      setBusyId(null);
    }
  }

  async function handleReject(job: JobItem) {
    setBusyId(job.id);
    try {
      await apiRequest(`/jobs/${job.id}/reject`, {
        method: 'POST',
        token,
        body: { reason: rejectReason.trim() || 'Rejected by owner during Pending Approvals review.' },
        onUnauthorized,
      });
      if (selectedId === job.id) setSelectedId(null);
      await onRefresh();
      onNotify(`Marked "${job.title}" as Rejected (record & audit log preserved).`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Rejection failed.', true);
    } finally {
      setBusyId(null);
    }
  }

  async function handleMoveToApproval(job: JobItem) {
    setBusyId(job.id);
    try {
      await apiRequest(`/jobs/${job.id}/status`, {
        method: 'PATCH',
        token,
        body: { status: 'Awaiting Approval' },
        onUnauthorized,
      });
      await onRefresh();
      onNotify(`Moved "${job.title}" to Pending Approvals.`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Status update failed.', true);
    } finally {
      setBusyId(null);
    }
  }

  async function handleToggleSave(job: JobItem) {
    setBusyId(job.id);
    try {
      await apiRequest(`/jobs/${job.id}/save`, {
        method: 'POST',
        token,
        body: { saved: !job.is_saved },
        onUnauthorized,
      });
      await onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not update bookmark.', true);
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(job: JobItem) {
    setBusyId(job.id);
    try {
      await apiRequest(`/jobs/${job.id}`, {
        method: 'DELETE',
        token,
        onUnauthorized,
      });
      if (selectedId === job.id) setSelectedId(null);
      await onRefresh();
      onNotify(`Removed "${job.title}".`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Delete failed.', true);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-[#23252A]">
        <div>
          <h2 className="text-lg font-semibold text-white">{heading}</h2>
          <p className="text-xs text-[#A1A1AA] mt-0.5">{subtext}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          {mode === 'matched' && (
            <div className="inline-flex rounded-lg border border-[#23252A] bg-[#111215] p-0.5 text-xs">
              <button
                type="button"
                onClick={() => {
                  setMatchedTab('scored');
                  setSelectedId(null);
                }}
                className={`px-3 py-1.5 rounded-md font-medium cursor-pointer transition-colors ${
                  matchedTab === 'scored' ? 'bg-[#1F2127] text-white' : 'text-[#A1A1AA] hover:text-white'
                }`}
              >
                AI Matched ({scoredCount})
              </button>
              <button
                type="button"
                onClick={() => {
                  setMatchedTab('unscored');
                  setMinScore(0);
                  setSelectedId(null);
                }}
                className={`px-3 py-1.5 rounded-md font-medium cursor-pointer transition-colors ${
                  matchedTab === 'unscored' ? 'bg-[#1F2127] text-white' : 'text-[#A1A1AA] hover:text-white'
                }`}
              >
                Unscored ({unscoredCount})
              </button>
            </div>
          )}
          <button
            type="button"
            onClick={onOpenAddModal}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#E24A1A] hover:bg-[#c83f15] text-xs font-medium text-white cursor-pointer whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5" />
            Add Job URL / Alert
          </button>
        </div>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2.5">
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Filter by role, company, location, or source..."
          className="flex-1 min-w-[200px] rounded-lg bg-[#111215] border border-[#23252A] px-3.5 py-2 text-sm text-white placeholder:text-[#52525B] focus:outline-none focus:border-[#E24A1A]"
        />
        <select
          aria-label="Source filter"
          value={sourceFilter}
          onChange={(e) => setSourceFilter(e.target.value)}
          className="rounded-lg bg-[#111215] border border-[#23252A] px-3 py-2 text-xs text-zinc-200 focus:outline-none focus:border-[#E24A1A]"
        >
          <option value="ALL">All sources</option>
          <option value="LinkedIn">LinkedIn</option>
          <option value="Naukri">Naukri</option>
          <option value="Company Careers">Company Careers</option>
          <option value="Public Feeds">Public Feeds</option>
          <option value="Manual Entries">Manual Entries</option>
        </select>
        <select
          aria-label="Location region filter"
          value={regionFilter}
          onChange={(e) => setRegionFilter(e.target.value)}
          className="rounded-lg bg-[#111215] border border-[#23252A] px-3 py-2 text-xs text-zinc-200 focus:outline-none focus:border-[#E24A1A]"
        >
          <option value="ALL">All regions</option>
          <option value="India">India (Primary)</option>
          <option value="International Remote (India Eligible)">International Remote (India Eligible)</option>
          <option value="Outside India / Restricted">Outside India / Restricted</option>
          <option value="Unclassified">Unclassified</option>
        </select>
        {matchedTab === 'scored' && (
          <select
            aria-label="Minimum match score"
            value={minScore}
            onChange={(e) => setMinScore(Number(e.target.value))}
            className="rounded-lg bg-[#111215] border border-[#23252A] px-3 py-2 text-xs text-zinc-200 focus:outline-none focus:border-[#E24A1A]"
          >
            <option value={0}>All scores</option>
            <option value={60}>Score &ge; 60%</option>
            <option value={75}>Score &ge; 75%</option>
            <option value={90}>Score &ge; 90% (High Match)</option>
          </select>
        )}
        {mode === 'matched' && matchedTab === 'scored' && (
          <select
            aria-label="Status filter"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="rounded-lg bg-[#111215] border border-[#23252A] px-3 py-2 text-xs text-zinc-200 focus:outline-none focus:border-[#E24A1A]"
          >
            <option value="ALL">All statuses</option>
            <option value="Matched">Matched</option>
            <option value="Awaiting Approval">Awaiting Approval</option>
            <option value="Approved">Approved</option>
            <option value="Submitted">Submitted</option>
            <option value="Interview">Interview</option>
            <option value="Rejected">Rejected</option>
            <option value="Withdrawn">Withdrawn</option>
          </select>
        )}
      </div>

      {loading && jobs.length === 0 ? (
        <div className="h-72 rounded-xl bg-[#111215] border border-[#23252A] animate-pulse" />
      ) : filtered.length === 0 ? (
        <div className="bg-[#111215] border border-[#23252A] rounded-xl p-10 text-center">
          <p className="text-sm font-medium text-white">No jobs match this view.</p>
          <p className="text-xs text-[#A1A1AA] mt-1">
            {mode === 'approvals'
              ? 'Jobs scoring >= 90% (or manually queued) automatically appear here with pre-drafted cover letters and form values.'
              : mode === 'matched' && matchedTab === 'scored' && unscoredCount > 0
                ? `${unscoredCount} unscored import(s) are waiting in the Unscored tab for AI analysis.`
                : 'Import a LinkedIn/Naukri job-alert email, add a job URL, or run permitted discovery from Overview.'}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Job List */}
          <div className="lg:col-span-5 bg-[#111215] border border-[#23252A] rounded-xl overflow-hidden divide-y divide-[#1D1F24]">
            {filtered.map((job) => {
              const active = selectedJob?.id === job.id;
              const jobApp = applications.find((a) => a.job_id === job.id);
              return (
                <button
                  key={job.id}
                  type="button"
                  onClick={() => setSelectedId(job.id)}
                  className={`w-full text-left px-4 py-3.5 transition-colors cursor-pointer ${
                    active ? 'bg-[#191B21]' : 'hover:bg-[#15171C]'
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-white truncate">{job.title}</p>
                      <p className="text-xs text-[#A1A1AA] truncate mt-0.5">
                        {job.company_name} · Source: {job.source_name}
                      </p>
                    </div>
                    <span className={`text-xs font-mono tabular-nums shrink-0 ${job.match_score !== null ? 'text-[#FFD985]' : 'text-[#71717A]'}`}>
                      {job.match_score !== null ? `${job.match_score}%` : 'Unscored'}
                    </span>
                  </div>
                  <div className="mt-2 flex items-center justify-between gap-2 text-xs text-[#71717A]">
                    <span className="truncate">
                      {[
                        job.location || 'Location N/S',
                        job.region_bucket && job.region_bucket !== 'Unclassified' ? job.region_bucket : '',
                        jobApp?.missing_info && jobApp.missing_info.some((m) => !m.ownerResponse)
                          ? `${jobApp.missing_info.filter((m) => !m.ownerResponse).length} info needed`
                          : '',
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                    <StatusText status={job.status} />
                  </div>
                </button>
              );
            })}
          </div>

          {/* Detail Inspector */}
          {selectedJob && (
            <div className="lg:col-span-7 bg-[#111215] border border-[#23252A] rounded-xl p-6 space-y-5">
              <div className="flex flex-wrap items-start justify-between gap-4 pb-4 border-b border-[#23252A]">
                <div>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-[#A1A1AA]">
                    <span>{selectedJob.company_name}</span>
                    <span aria-hidden="true">·</span>
                    <span className="text-zinc-200">{selectedJob.source_name}</span>
                    {selectedJob.region_bucket && selectedJob.region_bucket !== 'Unclassified' && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{selectedJob.region_bucket}</span>
                      </>
                    )}
                    {selectedJob.ai_model && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono">{selectedJob.ai_model}</span>
                      </>
                    )}
                  </div>
                  <h3 className="text-xl font-semibold text-white mt-1">{selectedJob.title}</h3>
                  <div className="mt-2 flex flex-wrap items-center gap-2.5 text-xs text-[#D4D4D8]">
                    <span>{selectedJob.location || 'Location not specified'}</span>
                    <span aria-hidden="true">/</span>
                    <span>{selectedJob.work_mode || 'Work mode not specified'}</span>
                    <span aria-hidden="true">/</span>
                    <span>{selectedJob.salary_info || 'Salary not specified'}</span>
                    {selectedJob.experience_required && (
                      <>
                        <span aria-hidden="true">/</span>
                        <span>Exp: {selectedJob.experience_required}</span>
                      </>
                    )}
                  </div>
                </div>
                <div className="text-right">
                  <p className="text-xs text-[#A1A1AA]">Match Score</p>
                  <p className={`text-2xl font-mono font-semibold tabular-nums ${selectedJob.match_score !== null ? 'text-[#FFD985]' : 'text-[#71717A]'}`}>
                    {selectedJob.match_score !== null ? `${selectedJob.match_score}/100` : 'Unscored'}
                  </p>
                  {selectedJob.is_relevant === false && (
                    <p className="text-[11px] text-amber-400 mt-0.5">Low relevance / Outside target</p>
                  )}
                </div>
              </div>

              {/* Action Controls */}
              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  disabled={busyId === selectedJob.id}
                  onClick={() => handleApprove(selectedJob)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#E24A1A] hover:bg-[#c83f15] disabled:opacity-60 text-xs font-medium text-white cursor-pointer"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  {mode === 'approvals'
                    ? 'Approve for Submission'
                    : selectedJob.status === 'Approved'
                      ? 'Open & Prepare Application'
                      : 'Approve & Prepare'}
                </button>

                {mode === 'approvals' && (
                  <>
                    <button
                      type="button"
                      disabled={busyId === selectedJob.id}
                      onClick={() => handleSaveDraft(selectedJob)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-[#2E3138] bg-[#16181D] hover:bg-[#1E2128] text-xs font-medium text-white cursor-pointer"
                    >
                      <Save className="w-3.5 h-3.5" />
                      Save Draft
                    </button>

                    <button
                      type="button"
                      disabled={busyId === selectedJob.id}
                      onClick={() => handleReject(selectedJob)}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-red-900/60 bg-red-950/30 hover:bg-red-950/50 text-xs font-medium text-red-300 cursor-pointer"
                    >
                      <XCircle className="w-3.5 h-3.5" />
                      Reject
                    </button>
                  </>
                )}

                {mode !== 'approvals' && (
                  <button
                    type="button"
                    disabled={busyId === selectedJob.id}
                    onClick={() => handleAnalyze(selectedJob)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-[#2E3138] bg-[#16181D] hover:bg-[#1E2128] text-xs font-medium text-white cursor-pointer"
                  >
                    <Sparkles className="w-3.5 h-3.5 text-[#FFD985]" />
                    {selectedJob.match_score !== null ? 'Re-run AI Match' : 'Run AI Match'}
                  </button>
                )}

                {mode !== 'approvals' &&
                  selectedJob.status !== 'Awaiting Approval' &&
                  selectedJob.status !== 'Approved' &&
                  selectedJob.status !== 'Submitted' && (
                    <button
                      type="button"
                      disabled={busyId === selectedJob.id}
                      onClick={() => handleMoveToApproval(selectedJob)}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[#2E3138] text-xs font-medium text-zinc-200 hover:bg-[#1A1C21] cursor-pointer"
                    >
                      <Clock className="w-3.5 h-3.5" />
                      Queue for Approval
                    </button>
                  )}

                <button
                  type="button"
                  disabled={busyId === selectedJob.id}
                  onClick={() => handleToggleSave(selectedJob)}
                  className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border text-xs font-medium cursor-pointer ${
                    selectedJob.is_saved
                      ? 'border-[#FFD985]/50 text-[#FFD985] bg-[#221B0D]'
                      : 'border-[#2E3138] text-zinc-200 hover:bg-[#1A1C21]'
                  }`}
                >
                  <Bookmark className="w-3.5 h-3.5" />
                  {selectedJob.is_saved ? 'Saved' : 'Save'}
                </button>

                <a
                  href={safeExternalUrl(selectedJob.job_url)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[#2E3138] text-xs font-medium text-zinc-200 hover:text-white hover:bg-[#1A1C21]"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  Official URL
                </a>

                {mode !== 'approvals' && (
                  <button
                    type="button"
                    disabled={busyId === selectedJob.id}
                    onClick={() => handleDelete(selectedJob)}
                    aria-label="Dismiss job"
                    className="ml-auto inline-flex items-center gap-1 px-2.5 py-2 rounded-lg text-xs text-red-400 hover:bg-red-950/40 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Dismiss
                  </button>
                )}
              </div>

              {/* Approval-Only Safeguard Banner in Pending Approvals */}
              {mode === 'approvals' && (
                <div className="rounded-lg border border-[#23252A] bg-[#09090B] px-4 py-3 text-xs text-[#D4D4D8] flex flex-wrap items-center justify-between gap-3">
                  <span>
                    <strong className="text-white">Approval-only safeguard:</strong> Nothing is ever submitted automatically. Review and edit the prepared materials below, then Approve when ready to open the official portal.
                  </span>
                  {linkedApp?.updated_at && (
                    <span className="font-mono text-[11px] text-[#71717A]">
                      Draft updated {linkedApp.updated_at.slice(0, 16).replace('T', ' ')}
                    </span>
                  )}
                </div>
              )}

              {/* Analysis Breakdown */}
              <div className="space-y-4 pt-2">
                {selectedJob.ai_rationale && (
                  <div>
                    <h4 className="text-xs font-semibold uppercase tracking-wider text-[#A1A1AA]">AI Suitability Summary</h4>
                    <p className="text-sm text-zinc-200 leading-relaxed mt-1">{selectedJob.ai_rationale}</p>
                    {selectedJob.experience_suitability && (
                      <p className="text-xs text-[#A1A1AA] mt-1.5">{selectedJob.experience_suitability}</p>
                    )}
                  </div>
                )}

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-[#1D1F24]">
                  <div>
                    <h4 className="text-xs font-semibold uppercase tracking-wider text-[#A1A1AA]">Matching Verified Skills</h4>
                    {selectedJob.matching_skills.length > 0 ? (
                      <p className="text-xs text-emerald-300 leading-relaxed mt-1.5">
                        {selectedJob.matching_skills.join(' · ')}
                      </p>
                    ) : (
                      <p className="text-xs text-[#71717A] mt-1.5">Run AI Match to inspect matching skills.</p>
                    )}
                  </div>
                  <div>
                    <h4 className="text-xs font-semibold uppercase tracking-wider text-[#A1A1AA]">Missing or Preferred Skills</h4>
                    {selectedJob.missing_skills.length > 0 ? (
                      <p className="text-xs text-amber-300 leading-relaxed mt-1.5">
                        {selectedJob.missing_skills.join(' · ')}
                      </p>
                    ) : (
                      <p className="text-xs text-[#71717A] mt-1.5">None identified yet.</p>
                    )}
                  </div>
                </div>

                {/* Pre-Approval Review & Editable Application Package (Pending Approvals mode) */}
                {mode === 'approvals' ? (
                  <div className="space-y-5 pt-4 border-t border-[#23252A]">
                    {/* Selected Resume Version */}
                    <div>
                      <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                        <label className="text-xs font-semibold uppercase tracking-wider text-[#A1A1AA]">
                          Selected Resume Version
                        </label>
                        <button
                          type="button"
                          disabled={busyId === selectedJob.id}
                          onClick={() => handlePrepareDraft(selectedJob)}
                          className="inline-flex items-center gap-1 text-xs text-[#FFD985] hover:underline cursor-pointer"
                        >
                          <Sparkles className="w-3 h-3" />
                          {draftCoverLetter ? 'Regenerate Package with Gemini' : 'Generate Package with Gemini'}
                        </button>
                      </div>
                      <select
                        value={draftResume}
                        onChange={(e) => setDraftResume(e.target.value)}
                        className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-xs text-white focus:outline-none focus:border-[#E24A1A]"
                      >
                        {(profile?.resume_versions || []).map((r) => (
                          <option key={r.id} value={r.name}>
                            {r.name} — {r.focus}
                          </option>
                        ))}
                        {draftResume && !(profile?.resume_versions || []).some((r) => r.name === draftResume) && (
                          <option value={draftResume}>{draftResume}</option>
                        )}
                      </select>
                      {linkedApp?.recommended_rationale && (
                        <p className="text-xs text-[#FFD985] mt-1.5">{linkedApp.recommended_rationale}</p>
                      )}
                    </div>

                    {/* Missing Information Requiring Owner Input */}
                    {draftMissingInfo.length > 0 && (
                      <div className="rounded-xl border border-amber-800/50 bg-[#17130C] p-4 space-y-3">
                        <div className="flex items-start gap-2">
                          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                          <div>
                            <h4 className="text-xs font-semibold uppercase tracking-wider text-amber-300">
                              Missing Information (Owner Input Required)
                            </h4>
                            <p className="text-xs text-[#D4D4D8] mt-0.5">
                              AI never invents unverified personal figures. Enter accurate details below if needed for this application.
                            </p>
                          </div>
                        </div>
                        <div className="space-y-2.5">
                          {draftMissingInfo.map((item, idx) => (
                            <div key={`${item.fieldKey}-${idx}`} className="space-y-1">
                              <label className="block text-xs font-medium text-white">
                                {item.question}
                              </label>
                              <p className="text-[11px] text-[#A1A1AA]">{item.reason}</p>
                              <input
                                type="text"
                                value={item.ownerResponse || ''}
                                onChange={(e) => {
                                  const next = [...draftMissingInfo];
                                  next[idx] = { ...next[idx], ownerResponse: e.target.value };
                                  setDraftMissingInfo(next);
                                }}
                                placeholder="Enter verified response (optional until applying)..."
                                className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-1.5 text-xs text-white focus:outline-none focus:border-[#E24A1A]"
                              />
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Prepared Application Form Fields */}
                    {draftPreparedFields.length > 0 && (
                      <div className="space-y-2.5">
                        <h4 className="text-xs font-semibold uppercase tracking-wider text-[#A1A1AA]">
                          Prepared Form Fields (Verified Profile Only)
                        </h4>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                          {draftPreparedFields.map((field, idx) => (
                            <div key={`${field.fieldName}-${idx}`} className="p-2.5 rounded-lg bg-[#09090B] border border-[#1D1F24] space-y-1">
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-[11px] font-medium text-[#D4D4D8]">{field.fieldName}</span>
                                <button
                                  type="button"
                                  onClick={() => copyValue(`prep-${idx}`, field.fieldValue)}
                                  className="inline-flex items-center gap-1 text-[11px] text-[#A1A1AA] hover:text-white cursor-pointer"
                                >
                                  <Copy className="w-3 h-3" />
                                  {copiedKey === `prep-${idx}` ? 'Copied' : 'Copy'}
                                </button>
                              </div>
                              <input
                                type="text"
                                value={field.fieldValue}
                                onChange={(e) => {
                                  const next = [...draftPreparedFields];
                                  next[idx] = { ...next[idx], fieldValue: e.target.value };
                                  setDraftPreparedFields(next);
                                }}
                                className="w-full rounded bg-[#111215] border border-[#23252A] px-2.5 py-1 text-xs text-white focus:outline-none focus:border-[#E24A1A]"
                              />
                              <p className="text-[10px] text-[#71717A] truncate">Source: {field.sourceBasis}</p>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Editable Tailored Cover Letter */}
                    <div>
                      <div className="flex items-center justify-between mb-1.5">
                        <label className="text-xs font-semibold uppercase tracking-wider text-[#A1A1AA]">
                          Editable Tailored Cover Letter
                        </label>
                        <button
                          type="button"
                          onClick={() => copyValue('cover', draftCoverLetter)}
                          className="inline-flex items-center gap-1 text-xs text-[#A1A1AA] hover:text-white cursor-pointer"
                        >
                          <Copy className="w-3 h-3" />
                          {copiedKey === 'cover' ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                      <textarea
                        rows={8}
                        value={draftCoverLetter}
                        onChange={(e) => setDraftCoverLetter(e.target.value)}
                        placeholder="Cover letter draft grounded in your verified PRARTS profile..."
                        className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3.5 py-2.5 text-sm text-zinc-100 leading-relaxed focus:outline-none focus:border-[#E24A1A]"
                      />
                    </div>

                    {/* Screening Questions & Answers */}
                    <div className="space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h4 className="text-xs font-semibold uppercase tracking-wider text-[#A1A1AA]">
                          Prepared Screening Answers
                        </h4>
                      </div>
                      {draftScreeningQa.length === 0 ? (
                        <p className="text-xs text-[#71717A]">
                          No screening questions drafted yet. Add portal questions below and click Generate Package with Gemini.
                        </p>
                      ) : (
                        draftScreeningQa.map((qa, idx) => (
                          <div key={idx} className="space-y-1.5 p-3 rounded-lg bg-[#09090B] border border-[#1D1F24]">
                            <div className="flex items-start justify-between gap-2">
                              <p className="text-xs font-medium text-zinc-200">{qa.question}</p>
                              <button
                                type="button"
                                onClick={() => copyValue(`qa-${idx}`, qa.answer)}
                                className="inline-flex items-center gap-1 text-[11px] text-[#A1A1AA] hover:text-white shrink-0 cursor-pointer"
                              >
                                <Copy className="w-3 h-3" />
                                {copiedKey === `qa-${idx}` ? 'Copied' : 'Copy'}
                              </button>
                            </div>
                            <textarea
                              rows={3}
                              value={qa.answer}
                              onChange={(e) => {
                                const next = [...draftScreeningQa];
                                next[idx] = { ...next[idx], answer: e.target.value };
                                setDraftScreeningQa(next);
                              }}
                              className="w-full rounded-lg bg-[#111215] border border-[#27272A] px-3 py-2 text-xs text-zinc-200 focus:outline-none focus:border-[#E24A1A]"
                            />
                          </div>
                        ))
                      )}
                      <div>
                        <label className="block text-xs text-[#A1A1AA] mb-1">
                          Add portal-specific screening questions before regenerating (optional, one per line)
                        </label>
                        <textarea
                          rows={2}
                          value={customQuestionsInput}
                          onChange={(e) => setCustomQuestionsInput(e.target.value)}
                          placeholder="Paste portal questions here and click Regenerate Package with Gemini..."
                          className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-xs text-white focus:outline-none focus:border-[#E24A1A]"
                        />
                      </div>
                    </div>

                    {/* Rejection Reason & Notes */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-[#1D1F24]">
                      <div>
                        <label className="block text-xs text-[#A1A1AA] mb-1">Private Notes</label>
                        <input
                          type="text"
                          value={draftNotes}
                          onChange={(e) => setDraftNotes(e.target.value)}
                          placeholder="Notes before approving..."
                          className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-1.5 text-xs text-white focus:outline-none focus:border-[#E24A1A]"
                        />
                      </div>
                      <div>
                        <label className="block text-xs text-[#A1A1AA] mb-1">Reject Reason (optional)</label>
                        <input
                          type="text"
                          value={rejectReason}
                          onChange={(e) => setRejectReason(e.target.value)}
                          placeholder="Why this role is rejected (keeps audit log)..."
                          className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-1.5 text-xs text-white focus:outline-none focus:border-[#E24A1A]"
                        />
                      </div>
                    </div>
                  </div>
                ) : (
                  <>
                    {selectedJob.recommended_resume && (
                      <div className="pt-2 border-t border-[#1D1F24]">
                        <h4 className="text-xs font-semibold uppercase tracking-wider text-[#A1A1AA]">Recommended Resume Version</h4>
                        <p className="text-sm text-[#FFD985] mt-1">{selectedJob.recommended_resume}</p>
                      </div>
                    )}
                    {linkedApp && selectedJob.status === 'Awaiting Approval' && (
                      <div className="pt-2 border-t border-[#1D1F24] flex items-center justify-between gap-3">
                        <p className="text-xs text-zinc-300">
                          Application draft is prepared and waiting in Pending Approvals.
                        </p>
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedId(selectedJob.id);
                            onNavigate('approvals');
                          }}
                          className="text-xs text-[#FFD985] hover:underline cursor-pointer shrink-0"
                        >
                          Review Draft &rarr;
                        </button>
                      </div>
                    )}
                  </>
                )}

                {selectedJob.responsibilities.length > 0 && (
                  <div className="pt-2 border-t border-[#1D1F24]">
                    <h4 className="text-xs font-semibold uppercase tracking-wider text-[#A1A1AA]">Key Responsibilities</h4>
                    <ul className="mt-1.5 space-y-1 text-xs text-zinc-300 list-disc list-inside">
                      {selectedJob.responsibilities.map((r, i) => (
                        <li key={i}>{r}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {selectedJob.description_text && (
                  <div className="pt-2 border-t border-[#1D1F24]">
                    <h4 className="text-xs font-semibold uppercase tracking-wider text-[#A1A1AA]">Job Description</h4>
                    <p className="text-xs text-[#A1A1AA] whitespace-pre-line leading-relaxed mt-1.5 max-h-60 overflow-y-auto">
                      {selectedJob.description_text}
                    </p>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
