import React, { useMemo, useState } from 'react';
import {
  Bookmark,
  CheckCircle2,
  ExternalLink,
  Plus,
  Sparkles,
  Trash2,
  Clock,
} from 'lucide-react';
import { apiRequest, safeExternalUrl } from '../api.ts';
import { StatusText } from '../components/StatusBadge.tsx';
import type { DashboardSection, JobItem } from '../types.ts';

interface JobsViewProps {
  mode: 'matched' | 'approvals' | 'saved';
  token: string;
  jobs: JobItem[];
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
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);

  const filtered = useMemo(() => {
    return jobs.filter((j) => {
      if (mode === 'approvals' && j.status !== 'Awaiting Approval') return false;
      if (mode === 'saved' && !j.is_saved) return false;
      if (mode === 'matched' && statusFilter !== 'ALL' && j.status !== statusFilter) return false;
      if (minScore > 0 && (j.match_score ?? 0) < minScore) return false;
      if (search.trim()) {
        const q = search.trim().toLowerCase();
        const hay = `${j.title} ${j.company_name} ${j.location} ${j.source_name}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [jobs, mode, statusFilter, minScore, search]);

  const selectedJob = useMemo(() => {
    if (filtered.length === 0) return null;
    return filtered.find((j) => j.id === selectedId) || filtered[0];
  }, [filtered, selectedId]);

  const heading =
    mode === 'approvals'
      ? 'Pending Approvals'
      : mode === 'saved'
        ? 'Saved Jobs'
        : 'Matched Jobs';
  const subtext =
    mode === 'approvals'
      ? 'Jobs scored above your review threshold awaiting explicit approval before preparing application materials.'
      : mode === 'saved'
        ? 'Shortlisted design roles saved for closer review.'
        : 'All discovered and AI-evaluated roles deduplicated across permitted sources.';

  async function handleAnalyze(job: JobItem) {
    setBusyId(job.id);
    try {
      await apiRequest(`/jobs/${job.id}/analyze`, {
        method: 'POST',
        token,
        onUnauthorized,
      });
      await onRefresh();
      onNotify(`Updated Gemini AI match score for "${job.title}".`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'AI analysis failed.', true);
    } finally {
      setBusyId(null);
    }
  }

  async function handleApprove(job: JobItem) {
    setBusyId(job.id);
    try {
      const res = await apiRequest<{ prepError?: string }>(`/jobs/${job.id}/approve`, {
        method: 'POST',
        token,
        body: { prepareWithAi: true },
        onUnauthorized,
      });
      await onRefresh();
      onNotify(
        res.prepError
          ? `Approved "${job.title}". Note: ${res.prepError}`
          : `Approved "${job.title}" and prepared tailored application package.`,
      );
      onNavigate('applications');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Approval failed.', true);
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
        <button
          type="button"
          onClick={onOpenAddModal}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#E24A1A] hover:bg-[#c83f15] text-xs font-medium text-white cursor-pointer whitespace-nowrap"
        >
          <Plus className="w-3.5 h-3.5" />
          Add Job URL / Alert
        </button>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-3">
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Filter by role, company, location, or source..."
          className="flex-1 min-w-[220px] rounded-lg bg-[#111215] border border-[#23252A] px-3.5 py-2 text-sm text-white placeholder:text-[#52525B] focus:outline-none focus:border-[#E24A1A]"
        />
        <select
          aria-label="Minimum match score"
          value={minScore}
          onChange={(e) => setMinScore(Number(e.target.value))}
          className="rounded-lg bg-[#111215] border border-[#23252A] px-3 py-2 text-xs text-zinc-200 focus:outline-none focus:border-[#E24A1A]"
        >
          <option value={0}>All scores</option>
          <option value={60}>Score &ge; 60%</option>
          <option value={75}>Score &ge; 75%</option>
          <option value={85}>Score &ge; 85%</option>
        </select>
        {mode === 'matched' && (
          <select
            aria-label="Status filter"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="rounded-lg bg-[#111215] border border-[#23252A] px-3 py-2 text-xs text-zinc-200 focus:outline-none focus:border-[#E24A1A]"
          >
            <option value="ALL">All statuses</option>
            <option value="New">New</option>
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
              ? 'Analyze discovered jobs or add a target role URL to queue matches for approval.'
              : 'Add a job URL, paste a LinkedIn/Naukri alert email, or run permitted discovery from Overview.'}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Job List */}
          <div className="lg:col-span-5 bg-[#111215] border border-[#23252A] rounded-xl overflow-hidden divide-y divide-[#1D1F24]">
            {filtered.map((job) => {
              const active = selectedJob?.id === job.id;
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
                        {job.company_name} · {job.source_name}
                      </p>
                    </div>
                    <span className="text-xs font-mono tabular-nums text-[#FFD985] shrink-0">
                      {job.match_score !== null ? `${job.match_score}%` : '--'}
                    </span>
                  </div>
                  <div className="mt-2 flex items-center justify-between gap-2 text-xs text-[#71717A]">
                    <span className="truncate">
                      {[job.location || 'Location N/S', job.work_mode || ''].filter(Boolean).join(' · ')}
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
                  <div className="flex items-center gap-2.5 text-xs text-[#A1A1AA]">
                    <span>{selectedJob.company_name}</span>
                    <span aria-hidden="true">·</span>
                    <span>{selectedJob.source_name}</span>
                    {selectedJob.ai_model && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono">{selectedJob.ai_model}</span>
                      </>
                    )}
                  </div>
                  <h3 className="text-xl font-semibold text-white mt-1">{selectedJob.title}</h3>
                  <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-[#D4D4D8]">
                    <span>{selectedJob.location || 'Location not specified'}</span>
                    <span aria-hidden="true">/</span>
                    <span>{selectedJob.work_mode || 'Work mode not specified'}</span>
                    <span aria-hidden="true">/</span>
                    <span>{selectedJob.salary_info || 'Salary not specified'}</span>
                  </div>
                </div>
                <div className="text-right">
                  <p className="text-xs text-[#A1A1AA]">Match Score</p>
                  <p className="text-2xl font-mono font-semibold tabular-nums text-[#FFD985]">
                    {selectedJob.match_score !== null ? `${selectedJob.match_score}/100` : 'Pending'}
                  </p>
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
                  {selectedJob.status === 'Approved' ? 'Open & Prepare Application' : 'Approve & Prepare'}
                </button>

                <button
                  type="button"
                  disabled={busyId === selectedJob.id}
                  onClick={() => handleAnalyze(selectedJob)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-[#2E3138] bg-[#16181D] hover:bg-[#1E2128] text-xs font-medium text-white cursor-pointer"
                >
                  <Sparkles className="w-3.5 h-3.5 text-[#FFD985]" />
                  {selectedJob.match_score !== null ? 'Re-run AI Match' : 'Run AI Match'}
                </button>

                {selectedJob.status !== 'Awaiting Approval' && selectedJob.status !== 'Approved' && selectedJob.status !== 'Submitted' && (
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
              </div>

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

                {selectedJob.recommended_resume && (
                  <div className="pt-2 border-t border-[#1D1F24]">
                    <h4 className="text-xs font-semibold uppercase tracking-wider text-[#A1A1AA]">Recommended Resume Version</h4>
                    <p className="text-sm text-[#FFD985] mt-1">{selectedJob.recommended_resume}</p>
                  </div>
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
