import React, { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Copy, ExternalLink, Sparkles, Save, ClipboardCheck } from 'lucide-react';
import { apiRequest, safeExternalUrl } from '../api.ts';
import { StatusText } from '../components/StatusBadge.tsx';
import type {
  ApplicationItem,
  JobStatus,
  MissingInfoItem,
  PreparedFormField,
  ProfileData,
} from '../types.ts';

interface ApplicationsViewProps {
  token: string;
  applications: ApplicationItem[];
  profile: ProfileData | null;
  loading: boolean;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, isError?: boolean) => void;
  onUnauthorized: () => void;
}

export function ApplicationsView({
  token,
  applications,
  profile,
  loading,
  onRefresh,
  onNotify,
  onUnauthorized,
}: ApplicationsViewProps) {
  const [viewFilter, setViewFilter] = useState<'active' | 'rejected' | 'all'>('active');
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [resumeVersion, setResumeVersion] = useState('');
  const [coverLetter, setCoverLetter] = useState('');
  const [notes, setNotes] = useState('');
  const [status, setStatus] = useState<JobStatus>('Approved');
  const [screeningQa, setScreeningQa] = useState<Array<{ question: string; answer: string }>>([]);
  const [preparedFields, setPreparedFields] = useState<PreparedFormField[]>([]);
  const [missingInfo, setMissingInfo] = useState<MissingInfoItem[]>([]);
  const [customQuestionsInput, setCustomQuestionsInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const visibleApplications = useMemo(() => {
    return applications.filter((app) => {
      if (viewFilter === 'active') {
        return ['Approved', 'Submitted', 'Interview'].includes(app.status);
      }
      if (viewFilter === 'rejected') {
        return ['Rejected', 'Withdrawn'].includes(app.status);
      }
      return true;
    });
  }, [applications, viewFilter]);

  const selectedApp = useMemo(() => {
    if (visibleApplications.length === 0) return null;
    return visibleApplications.find((a) => a.id === selectedId) || visibleApplications[0];
  }, [visibleApplications, selectedId]);

  useEffect(() => {
    if (!selectedApp) return;
    setResumeVersion(selectedApp.resume_version || profile?.resume_versions[0]?.name || '');
    setCoverLetter(selectedApp.cover_letter || '');
    setNotes(selectedApp.notes || '');
    setStatus(selectedApp.status);
    setScreeningQa(selectedApp.screening_qa || []);
    setPreparedFields(selectedApp.prepared_fields || []);
    setMissingInfo(selectedApp.missing_info || []);
  }, [selectedApp, profile]);

  async function copyText(key: string, text: string) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      onNotify('Clipboard copy was blocked by the browser.', true);
    }
  }

  async function handleSaveEdits() {
    if (!selectedApp) return;
    setBusy(true);
    try {
      await apiRequest(`/applications/${selectedApp.id}`, {
        method: 'PATCH',
        token,
        body: {
          resume_version: resumeVersion,
          cover_letter: coverLetter,
          screening_qa: screeningQa,
          prepared_fields: preparedFields,
          missing_info: missingInfo,
          notes,
          status,
        },
        onUnauthorized,
      });
      await onRefresh();
      onNotify('Saved application draft and tracker updates.');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Save failed.', true);
    } finally {
      setBusy(false);
    }
  }

  async function handleGeneratePrep() {
    if (!selectedApp) return;
    setBusy(true);
    try {
      const questions = customQuestionsInput
        .split('\n')
        .map((q) => q.trim())
        .filter(Boolean);
      await apiRequest(`/jobs/${selectedApp.job_id}/prepare`, {
        method: 'POST',
        token,
        body: { questions },
        onUnauthorized,
      });
      await onRefresh();
      setCustomQuestionsInput('');
      onNotify('Prepared tailored cover letter, resume recommendation, and assisted form fields.');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Application preparation failed.', true);
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmSubmitted() {
    if (!selectedApp) return;
    setBusy(true);
    try {
      const res = await apiRequest<{ whatsappResult?: { status: string } }>(
        `/applications/${selectedApp.id}/confirm-submitted`,
        {
          method: 'POST',
          token,
          body: { applicationDate: new Date().toISOString().slice(0, 10) },
          onUnauthorized,
        },
      );
      await onRefresh();
      const waNote = res.whatsappResult?.status === 'sent' ? ' WhatsApp confirmation sent.' : '';
      onNotify(`Confirmed submission recorded for "${selectedApp.job_title}".${waNote}`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Could not confirm submission.', true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-[#23252A]">
        <div>
          <h2 className="text-lg font-semibold text-white">Applications Tracker &amp; Assisted Form Fill</h2>
          <p className="text-xs text-[#A1A1AA] mt-0.5">
            Approval-only preparation. Copy verified fields, tailored cover letter, and screening answers onto the official portal, then confirm manual submission.
          </p>
        </div>
        <select
          aria-label="Application list filter"
          value={viewFilter}
          onChange={(e) => {
            setViewFilter(e.target.value as 'active' | 'rejected' | 'all');
            setSelectedId(null);
          }}
          className="rounded-lg bg-[#111215] border border-[#23252A] px-3 py-2 text-xs text-zinc-200 focus:outline-none focus:border-[#E24A1A]"
        >
          <option value="active">Approved &amp; Submitted</option>
          <option value="rejected">Rejected / Withdrawn</option>
          <option value="all">All Records (incl. Drafts)</option>
        </select>
      </div>

      {loading && applications.length === 0 ? (
        <div className="h-64 rounded-xl bg-[#111215] border border-[#23252A] animate-pulse" />
      ) : visibleApplications.length === 0 ? (
        <div className="bg-[#111215] border border-[#23252A] rounded-xl p-10 text-center">
          <p className="text-sm font-medium text-white">
            {viewFilter === 'rejected'
              ? 'No rejected or withdrawn applications.'
              : 'No approved applications ready yet.'}
          </p>
          <p className="text-xs text-[#A1A1AA] mt-1">
            {viewFilter === 'rejected'
              ? 'Rejected jobs remain preserved here with their full audit history.'
              : 'Review pre-drafted high-match jobs in Pending Approvals and approve them to unlock manual submission.'}
          </p>
        </div>
      ) : (
        <>
          {/* Tracker Table */}
          <div className="bg-[#111215] border border-[#23252A] rounded-xl overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-[#23252A] text-[#A1A1AA]">
                  <th className="py-3 px-4 font-medium">Company</th>
                  <th className="py-3 px-4 font-medium">Job Title</th>
                  <th className="py-3 px-4 font-medium">Source</th>
                  <th className="py-3 px-4 font-medium text-right">Match</th>
                  <th className="py-3 px-4 font-medium">Resume Version</th>
                  <th className="py-3 px-4 font-medium">Applied Date</th>
                  <th className="py-3 px-4 font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1D1F24]">
                {visibleApplications.map((app) => {
                  const active = selectedApp?.id === app.id;
                  return (
                    <tr
                      key={app.id}
                      onClick={() => setSelectedId(app.id)}
                      className={`cursor-pointer transition-colors ${active ? 'bg-[#191B21]' : 'hover:bg-[#15171C]'}`}
                    >
                      <td className="py-3 px-4 font-medium text-white">{app.company_name}</td>
                      <td className="py-3 px-4 text-zinc-200">{app.job_title}</td>
                      <td className="py-3 px-4 text-[#A1A1AA]">{app.job_source}</td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-[#FFD985]">
                        {app.match_score !== null ? `${app.match_score}%` : '--'}
                      </td>
                      <td className="py-3 px-4 text-zinc-300 max-w-[200px] truncate">{app.resume_version || '--'}</td>
                      <td className="py-3 px-4 font-mono tabular-nums text-[#A1A1AA]">{app.application_date || 'Not submitted'}</td>
                      <td className="py-3 px-4">
                        <StatusText status={app.status} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Preparation, Assisted Form-Fill & Review Workspace */}
          {selectedApp && (
            <div className="bg-[#111215] border border-[#23252A] rounded-xl p-6 space-y-5">
              <div className="flex flex-wrap items-start justify-between gap-4 pb-4 border-b border-[#23252A]">
                <div>
                  <p className="text-xs text-[#A1A1AA]">
                    {selectedApp.company_name} · {selectedApp.job_source}
                  </p>
                  <h3 className="text-lg font-semibold text-white mt-0.5">{selectedApp.job_title}</h3>
                  {selectedApp.recommended_rationale && (
                    <p className="text-xs text-[#FFD985] mt-1">{selectedApp.recommended_rationale}</p>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <a
                    href={safeExternalUrl(selectedApp.job_url)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#E24A1A] hover:bg-[#c83f15] text-xs font-medium text-white whitespace-nowrap"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    Apply on Official Page
                  </a>

                  {!selectedApp.submitted_confirmed_at && selectedApp.approved_at && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={handleConfirmSubmitted}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border border-emerald-700/70 bg-emerald-950/40 hover:bg-emerald-900/50 text-xs font-medium text-emerald-300 cursor-pointer whitespace-nowrap"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      Confirm Application Submitted
                    </button>
                  )}
                </div>
              </div>

              {/* Assisted Form-Fill Helper */}
              <div className="rounded-xl bg-[#09090B] border border-[#23252A] p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <ClipboardCheck className="w-4 h-4 text-[#FFD985]" />
                    <h4 className="text-xs font-semibold uppercase tracking-wider text-white">
                      Assisted Form-Fill Helper (Verified Fields)
                    </h4>
                  </div>
                  <p className="text-[11px] text-[#A1A1AA]">
                    Assisted copy only — review everything on the official portal and submit manually.
                  </p>
                </div>

                {preparedFields.length === 0 ? (
                  <p className="text-xs text-[#71717A]">
                    No prepared form fields yet. Click Prepare Screening Answers or Regenerate to populate verified profile fields.
                  </p>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                    {preparedFields.map((field, idx) => (
                      <div key={`${field.fieldName}-${idx}`} className="p-2.5 rounded-lg bg-[#111215] border border-[#1D1F24] space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] font-medium text-[#D4D4D8] truncate">{field.fieldName}</span>
                          <button
                            type="button"
                            onClick={() => copyText(`field-${idx}`, field.fieldValue)}
                            className="inline-flex items-center gap-1 text-[11px] text-[#FFD985] hover:underline shrink-0 cursor-pointer"
                          >
                            <Copy className="w-3 h-3" />
                            {copiedKey === `field-${idx}` ? 'Copied' : 'Copy'}
                          </button>
                        </div>
                        <input
                          type="text"
                          value={field.fieldValue}
                          onChange={(e) => {
                            const next = [...preparedFields];
                            next[idx] = { ...next[idx], fieldValue: e.target.value };
                            setPreparedFields(next);
                          }}
                          className="w-full rounded bg-[#09090B] border border-[#23252A] px-2 py-1 text-xs text-white focus:outline-none focus:border-[#E24A1A]"
                        />
                        <p className="text-[10px] text-[#71717A] truncate">{field.sourceBasis}</p>
                      </div>
                    ))}
                  </div>
                )}

                {missingInfo.length > 0 && (
                  <div className="pt-2 border-t border-[#1D1F24] space-y-2">
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-amber-300">
                      Portal Questions / Missing Info Notes
                    </p>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                      {missingInfo.map((m, idx) => (
                        <div key={`${m.fieldKey}-${idx}`} className="p-2.5 rounded-lg bg-[#111215] border border-[#23252A] space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[11px] text-zinc-200">{m.question}</span>
                            {m.ownerResponse && (
                              <button
                                type="button"
                                onClick={() => copyText(`missing-${idx}`, m.ownerResponse || '')}
                                className="inline-flex items-center gap-1 text-[11px] text-[#FFD985] hover:underline shrink-0 cursor-pointer"
                              >
                                <Copy className="w-3 h-3" />
                                {copiedKey === `missing-${idx}` ? 'Copied' : 'Copy'}
                              </button>
                            )}
                          </div>
                          <input
                            type="text"
                            value={m.ownerResponse || ''}
                            onChange={(e) => {
                              const next = [...missingInfo];
                              next[idx] = { ...next[idx], ownerResponse: e.target.value };
                              setMissingInfo(next);
                            }}
                            placeholder="Enter verified value if requested on portal..."
                            className="w-full rounded bg-[#09090B] border border-[#23252A] px-2 py-1 text-xs text-white focus:outline-none focus:border-[#E24A1A]"
                          />
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                {/* Left: Cover Letter & Resume */}
                <div className="lg:col-span-7 space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-[#D4D4D8] mb-1.5">Recommended Resume Version</label>
                      <select
                        value={resumeVersion}
                        onChange={(e) => setResumeVersion(e.target.value)}
                        className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-xs text-white focus:outline-none focus:border-[#E24A1A]"
                      >
                        {(profile?.resume_versions || []).map((r) => (
                          <option key={r.id} value={r.name}>
                            {r.name}
                          </option>
                        ))}
                        {resumeVersion && !(profile?.resume_versions || []).some((r) => r.name === resumeVersion) && (
                          <option value={resumeVersion}>{resumeVersion}</option>
                        )}
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-[#D4D4D8] mb-1.5">Application Status</label>
                      <select
                        value={status}
                        onChange={(e) => setStatus(e.target.value as JobStatus)}
                        className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-xs text-white focus:outline-none focus:border-[#E24A1A]"
                      >
                        <option value="Approved">Approved (Ready to Submit)</option>
                        {selectedApp.submitted_confirmed_at && <option value="Submitted">Submitted (Confirmed)</option>}
                        <option value="Interview">Interview</option>
                        <option value="Rejected">Rejected</option>
                        <option value="Withdrawn">Withdrawn</option>
                      </select>
                    </div>
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <label className="text-xs font-medium text-[#D4D4D8]">Tailored Cover Letter</label>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => copyText('cover-letter', coverLetter)}
                          className="inline-flex items-center gap-1 text-xs text-[#A1A1AA] hover:text-white cursor-pointer"
                        >
                          <Copy className="w-3 h-3" />
                          {copiedKey === 'cover-letter' ? 'Copied' : 'Copy'}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={handleGeneratePrep}
                          className="inline-flex items-center gap-1 text-xs text-[#FFD985] hover:underline cursor-pointer"
                        >
                          <Sparkles className="w-3 h-3" />
                          {coverLetter ? 'Regenerate' : 'Generate with Gemini'}
                        </button>
                      </div>
                    </div>
                    <textarea
                      rows={10}
                      value={coverLetter}
                      onChange={(e) => setCoverLetter(e.target.value)}
                      placeholder="Click 'Generate with Gemini' to draft a tailored cover letter grounded strictly in your verified PRARTS profile..."
                      className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3.5 py-2.5 text-sm text-zinc-100 leading-relaxed focus:outline-none focus:border-[#E24A1A]"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-[#D4D4D8] mb-1.5">Private Application Notes</label>
                    <textarea
                      rows={2}
                      value={notes}
                      onChange={(e) => setNotes(e.target.value)}
                      placeholder="Recruiter contact, follow-up reminder, interview notes..."
                      className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-xs text-white focus:outline-none focus:border-[#E24A1A]"
                    />
                  </div>
                </div>

                {/* Right: Screening Q&A */}
                <div className="lg:col-span-5 space-y-4">
                  <div>
                    <label className="block text-xs font-medium text-[#D4D4D8] mb-1.5">
                      Custom Screening Questions (optional, one per line)
                    </label>
                    <textarea
                      rows={3}
                      value={customQuestionsInput}
                      onChange={(e) => setCustomQuestionsInput(e.target.value)}
                      placeholder="Paste specific portal screening questions here before clicking Generate..."
                      className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-xs text-white focus:outline-none focus:border-[#E24A1A]"
                    />
                    <button
                      type="button"
                      disabled={busy}
                      onClick={handleGeneratePrep}
                      className="mt-2 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#2E3138] bg-[#16181D] hover:bg-[#1E2128] text-xs font-medium text-white cursor-pointer"
                    >
                      <Sparkles className="w-3.5 h-3.5 text-[#FFD985]" />
                      Prepare Screening Answers
                    </button>
                  </div>

                  <div className="space-y-3 pt-2 border-t border-[#1D1F24]">
                    <h4 className="text-xs font-semibold uppercase tracking-wider text-[#A1A1AA]">
                      Prepared Screening Answers
                    </h4>
                    {screeningQa.length === 0 ? (
                      <p className="text-xs text-[#71717A]">
                        No screening Q&amp;A prepared yet. Generate answers grounded strictly in your verified profile.
                      </p>
                    ) : (
                      screeningQa.map((qa, idx) => (
                        <div key={idx} className="space-y-1.5">
                          <div className="flex items-start justify-between gap-2">
                            <p className="text-xs font-medium text-zinc-200">{qa.question}</p>
                            <button
                              type="button"
                              onClick={() => copyText(`qa-${idx}`, qa.answer)}
                              className="inline-flex items-center gap-1 text-[11px] text-[#FFD985] hover:underline shrink-0 cursor-pointer"
                            >
                              <Copy className="w-3 h-3" />
                              {copiedKey === `qa-${idx}` ? 'Copied' : 'Copy'}
                            </button>
                          </div>
                          <textarea
                            rows={3}
                            value={qa.answer}
                            onChange={(e) => {
                              const next = [...screeningQa];
                              next[idx] = { ...next[idx], answer: e.target.value };
                              setScreeningQa(next);
                            }}
                            className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-xs text-zinc-200 focus:outline-none focus:border-[#E24A1A]"
                          />
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>

              <div className="pt-4 border-t border-[#23252A] flex items-center justify-between gap-4">
                <p className="text-xs text-[#71717A]">
                  {selectedApp.submitted_confirmed_at
                    ? `Confirmed submitted on ${selectedApp.submitted_confirmed_at.slice(0, 10)}`
                    : selectedApp.rejected_at
                      ? `Rejected on ${selectedApp.rejected_at.slice(0, 10)}`
                      : 'Status stays Approved until you manually apply and confirm submission.'}
                </p>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleSaveEdits}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#1E2128] hover:bg-[#282C35] border border-[#32353E] text-xs font-medium text-white cursor-pointer"
                >
                  <Save className="w-3.5 h-3.5" />
                  Save Changes
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
