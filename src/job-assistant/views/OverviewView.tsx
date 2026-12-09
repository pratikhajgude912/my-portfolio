import React from 'react';
import { RefreshCw, Plus, ExternalLink, CheckCircle2, AlertTriangle } from 'lucide-react';
import type { DashboardSection, OverviewResponse } from '../types.ts';
import { safeExternalUrl } from '../api.ts';
import { StatusText } from '../components/StatusBadge.tsx';

interface OverviewViewProps {
  overview: OverviewResponse | null;
  loading: boolean;
  runningDiscovery: boolean;
  onRunDiscovery: () => void;
  onOpenAddModal: () => void;
  onNavigate: (sec: DashboardSection) => void;
}

export function OverviewView({
  overview,
  loading,
  runningDiscovery,
  onRunDiscovery,
  onOpenAddModal,
  onNavigate,
}: OverviewViewProps) {
  if (loading && !overview) {
    return (
      <div className="space-y-4">
        <div className="grid grid-cols-2 lg:grid-cols-6 gap-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="h-24 rounded-lg bg-[#111215] border border-[#23252A] animate-pulse" />
          ))}
        </div>
        <div className="h-64 rounded-lg bg-[#111215] border border-[#23252A] animate-pulse" />
      </div>
    );
  }

  const stats = overview?.stats || {
    totalJobs: 0,
    matchedJobs: 0,
    unscoredCount: 0,
    indiaJobs: 0,
    intlRemoteJobs: 0,
    pendingApprovals: 0,
    approvedReady: 0,
    submittedCount: 0,
    interviewCount: 0,
    savedCount: 0,
  };

  const integrations = overview?.integrations;

  return (
    <div className="space-y-6">
      {/* Top Action Strip */}
      <div className="flex flex-wrap items-center justify-between gap-4 pb-5 border-b border-[#23252A]">
        <div>
          <h2 className="text-lg font-semibold text-white">Pipeline Overview</h2>
          <p className="text-xs text-[#A1A1AA] mt-0.5">
            Priority discovery (LinkedIn, Naukri, Company Careers, Public Feeds) · Auto-prep threshold &ge; {integrations?.highMatchThreshold ?? 90}% · India ({stats.indiaJobs}) &amp; Intl Remote India-Eligible ({stats.intlRemoteJobs}) · {stats.unscoredCount} unscored.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={onOpenAddModal}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-[#2E3138] bg-[#16181D] hover:bg-[#1E2128] text-xs font-medium text-white whitespace-nowrap cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            Add Job URL / Email Alert
          </button>
          <button
            type="button"
            onClick={onRunDiscovery}
            disabled={runningDiscovery}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#E24A1A] hover:bg-[#c83f15] disabled:opacity-60 text-xs font-medium text-white whitespace-nowrap cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${runningDiscovery ? 'animate-spin' : ''}`} />
            {runningDiscovery ? 'Checking Permitted Feeds...' : 'Run Permitted Discovery'}
          </button>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        {[
          { label: 'AI Matched', val: stats.matchedJobs, target: 'matched' as DashboardSection },
          { label: 'Pending Approvals', val: stats.pendingApprovals, target: 'approvals' as DashboardSection },
          { label: 'Approved Ready', val: stats.approvedReady, target: 'applications' as DashboardSection },
          { label: 'Submitted', val: stats.submittedCount, target: 'applications' as DashboardSection },
          { label: 'Interviews', val: stats.interviewCount, target: 'applications' as DashboardSection },
          { label: 'Saved Jobs', val: stats.savedCount, target: 'saved' as DashboardSection },
        ].map((kpi) => (
          <button
            key={kpi.label}
            type="button"
            onClick={() => onNavigate(kpi.target)}
            className="text-left rounded-lg bg-[#111215] border border-[#23252A] hover:border-[#3A3E47] p-4 transition-colors cursor-pointer"
          >
            <p className="text-xs text-[#A1A1AA]">{kpi.label}</p>
            <p className="text-2xl font-semibold text-white tabular-nums mt-1.5 font-mono">{kpi.val}</p>
          </button>
        ))}
      </div>

      {/* Two-Column Operational View */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        {/* Left: Recent Discovered / Matched Jobs & Audit Log */}
        <div className="lg:col-span-7 space-y-5">
          <div className="bg-[#111215] border border-[#23252A] rounded-xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-[#23252A] flex items-center justify-between">
              <h3 className="text-sm font-semibold text-white">Recent Jobs</h3>
              <button
                type="button"
                onClick={() => onNavigate('matched')}
                className="text-xs text-[#FFD985] hover:underline cursor-pointer"
              >
                View all matched
              </button>
            </div>
            {overview && overview.recentJobs.length > 0 ? (
              <div className="divide-y divide-[#1D1F24]">
                {overview.recentJobs.map((job) => (
                  <div key={job.id} className="px-5 py-3.5 flex items-center justify-between gap-4 hover:bg-[#16181D]">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-white truncate">{job.title}</p>
                      <p className="text-xs text-[#A1A1AA] truncate mt-0.5">
                        {job.company_name} · Source: {job.source_name}
                        {job.region_bucket && job.region_bucket !== 'Unclassified' ? ` · ${job.region_bucket}` : ''}
                      </p>
                    </div>
                    <div className="flex items-center gap-4 shrink-0">
                      <span className={`text-xs font-mono tabular-nums ${job.match_score !== null ? 'text-[#FFD985]' : 'text-[#71717A]'}`}>
                        {job.match_score !== null ? `${job.match_score}%` : 'Unscored'}
                      </span>
                      <StatusText status={job.status} />
                      <a
                        href={safeExternalUrl(job.job_url)}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={`Open ${job.title} listing`}
                        className="text-[#A1A1AA] hover:text-white"
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                      </a>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="p-8 text-center">
                <p className="text-sm text-[#D4D4D8]">No jobs tracked yet.</p>
                <p className="text-xs text-[#71717A] mt-1">
                  Run permitted discovery from public design feeds or add a job URL / forwarded alert email.
                </p>
                <button
                  type="button"
                  onClick={onOpenAddModal}
                  className="mt-4 inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#E24A1A] text-xs font-medium text-white cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add First Job Lead
                </button>
              </div>
            )}
          </div>

          {/* Audit Log */}
          <div className="bg-[#111215] border border-[#23252A] rounded-xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-[#23252A] flex items-center justify-between">
              <h3 className="text-sm font-semibold text-white">Audit Log</h3>
              <span className="text-[11px] text-[#71717A]">Discovery · AI Prep · Approvals · Submissions</span>
            </div>
            {overview?.recentAuditLogs && overview.recentAuditLogs.length > 0 ? (
              <div className="divide-y divide-[#1D1F24] max-h-72 overflow-y-auto">
                {overview.recentAuditLogs.map((log) => (
                  <div key={log.id} className="px-5 py-3 text-xs space-y-1">
                    <div className="flex items-center justify-between gap-2 text-[#A1A1AA]">
                      <span className="font-mono text-[11px] text-[#FFD985]">{log.event_type}</span>
                      <span className="font-mono tabular-nums text-[11px]">
                        {log.actor} · {log.created_at.slice(0, 16).replace('T', ' ')}
                      </span>
                    </div>
                    <p className="text-zinc-200">{log.summary}</p>
                  </div>
                ))}
              </div>
            ) : (
              <div className="p-6 text-xs text-[#71717A]">No audit events recorded yet.</div>
            )}
          </div>
        </div>

        {/* Right: Integration Readiness & Scheduler Log */}
        <div className="lg:col-span-5 space-y-5">
          <div className="bg-[#111215] border border-[#23252A] rounded-xl p-5">
            <div className="flex items-center justify-between mb-3.5">
              <h3 className="text-sm font-semibold text-white">Integration Readiness</h3>
              <button
                type="button"
                onClick={() => onNavigate('settings')}
                className="text-xs text-[#A1A1AA] hover:text-white cursor-pointer"
              >
                Configure
              </button>
            </div>
            <div className="space-y-2.5 text-xs">
              {[
                {
                  name: 'Cloud Scheduler Discovery (2-Hour Cron)',
                  ok: Boolean(
                    integrations?.scheduleEnabled &&
                      (integrations?.oidcSchedulerConfigured || integrations?.cronSecretConfigured),
                  ),
                  detail:
                    integrations?.oidcSchedulerConfigured || integrations?.cronSecretConfigured
                      ? `Target /api/job-assistant/scheduler/cron (${integrations?.scheduleIntervalMinutes ?? 120}m)${
                          integrations?.lastScheduledRunAt
                            ? ` · Last: ${integrations.lastScheduledRunAt.slice(0, 16).replace('T', ' ')}`
                            : ''
                        }${
                          integrations?.nextScheduledRunAt
                            ? ` · Next: ${integrations.nextScheduledRunAt.slice(0, 16).replace('T', ' ')}`
                            : ''
                        }`
                      : 'Configure SCHEDULER_OIDC_EMAIL or SCHEDULER_CRON_SECRET for Cloud Scheduler',
                },
                {
                  name: 'Gemini AI Matching & Auto-Prep',
                  ok: Boolean(integrations?.geminiConfigured),
                  detail: integrations?.geminiConfigured
                    ? `Active (${integrations.geminiModel}) · Auto-prep at >= ${integrations.highMatchThreshold ?? 90}%`
                    : 'Set GEMINI_API_KEY in server secrets',
                },
                {
                  name: 'WhatsApp Business Cloud API',
                  ok: Boolean(integrations?.whatsapp.ready && integrations?.whatsappOptIn),
                  detail: !integrations?.whatsapp.ready
                    ? 'Set WHATSAPP_ACCESS_TOKEN & WHATSAPP_PHONE_NUMBER_ID'
                    : integrations.whatsappOptIn
                      ? 'Credentials configured & opt-in active'
                      : 'Credentials set; enable consent opt-in in Settings',
                },
                {
                  name: 'Email Alert Webhook (LinkedIn / Naukri)',
                  ok: Boolean(integrations?.emailAlertWebhookConfigured),
                  detail: integrations?.emailAlertWebhookConfigured
                    ? 'Webhook secret configured (plus Gmail forwarding & manual paste ready)'
                    : 'Manual alert email paste ready; set JOB_ALERT_WEBHOOK_SECRET for Gmail forwarding',
                },
                {
                  name: 'Owner Firebase Authentication',
                  ok: true,
                  detail: 'Google Sign-In locked to verified PRARTS owner account',
                },
              ].map((item) => (
                <div key={item.name} className="flex items-start justify-between gap-3 py-2 border-b border-[#1D1F24] last:border-0">
                  <div>
                    <p className="font-medium text-zinc-200">{item.name}</p>
                    <p className="text-[#71717A] mt-0.5">{item.detail}</p>
                  </div>
                  {item.ok ? (
                    <span className="inline-flex items-center gap-1 text-emerald-400 shrink-0">
                      <CheckCircle2 className="w-3.5 h-3.5" /> Ready
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-amber-400 shrink-0">
                      <AlertTriangle className="w-3.5 h-3.5" /> Setup Needed
                    </span>
                  )}
                </div>
              ))}
            </div>
          </div>

          <div className="bg-[#111215] border border-[#23252A] rounded-xl p-5">
            <h3 className="text-sm font-semibold text-white mb-3">Recent Discovery Runs &amp; Alerts</h3>
            <div className="space-y-2.5 text-xs">
              {overview && overview.recentRuns.length > 0 ? (
                overview.recentRuns.slice(0, 4).map((r) => (
                  <div key={r.id} className="py-2 border-b border-[#1D1F24] last:border-0">
                    <div className="flex items-center justify-between text-[#A1A1AA]">
                      <span className="uppercase tracking-wider">{r.run_type} ({r.status})</span>
                      <span className="font-mono tabular-nums">{r.created_at.slice(0, 16).replace('T', ' ')}</span>
                    </div>
                    <p className="text-zinc-200 mt-1">{r.summary}</p>
                    {r.next_run_at && (
                      <p className="text-[11px] text-[#71717A] mt-0.5 font-mono">
                        Next scheduled window: {r.next_run_at.slice(0, 16).replace('T', ' ')}
                      </p>
                    )}
                    {r.error_detail && (
                      <p className="text-[11px] text-amber-400 mt-0.5">{r.error_detail}</p>
                    )}
                  </div>
                ))
              ) : (
                <p className="text-[#71717A]">No discovery runs recorded yet.</p>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
