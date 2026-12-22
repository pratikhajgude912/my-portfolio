import React, { useCallback, useEffect, useState } from 'react';
import {
  LayoutDashboard,
  Briefcase,
  Clock,
  FileCheck2,
  Bookmark,
  Settings,
  LogOut,
  Menu,
  X,
  BarChart3,
} from 'lucide-react';
import { logOut, subscribeAuthState } from '../lib/firebase.ts';
import { apiRequest } from './api.ts';
import { AuthGate } from './AuthGate.tsx';
import { AddJobModal } from './components/AddJobModal.tsx';
import type {
  ApplicationItem,
  DashboardSection,
  JobItem,
  OverviewResponse,
  ProfileData,
} from './types.ts';
import { OverviewView } from './views/OverviewView.tsx';
import { JobsView } from './views/JobsView.tsx';
import { ApplicationsView } from './views/ApplicationsView.tsx';
import { SettingsView } from './views/SettingsView.tsx';
import { AnalyticsView } from './views/AnalyticsView.tsx';

const NAV_ITEMS: Array<{ id: DashboardSection; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard },
  { id: 'analytics', label: 'Site Analytics', icon: BarChart3 },
  { id: 'matched', label: 'Matched Jobs', icon: Briefcase },
  { id: 'approvals', label: 'Pending Approvals', icon: Clock },
  { id: 'applications', label: 'Applications', icon: FileCheck2 },
  { id: 'saved', label: 'Saved Jobs', icon: Bookmark },
  { id: 'settings', label: 'Settings', icon: Settings },
];

const VALID_SECTIONS: DashboardSection[] = ['overview', 'analytics', 'matched', 'approvals', 'applications', 'saved', 'settings'];

function getInitialQueryState(): { section: DashboardSection; jobId: number | null } {
  if (typeof window === 'undefined') return { section: 'overview', jobId: null };
  const params = new URLSearchParams(window.location.search);
  const rawSection = params.get('section') as DashboardSection | null;
  const rawJobId = Number(params.get('jobId'));
  return {
    section: rawSection && VALID_SECTIONS.includes(rawSection) ? rawSection : 'overview',
    jobId: Number.isFinite(rawJobId) && rawJobId > 0 ? rawJobId : null,
  };
}

export function JobAssistantApp() {
  const initialQuery = getInitialQueryState();
  const [authChecking, setAuthChecking] = useState(true);
  const [authError, setAuthError] = useState('');
  const [token, setToken] = useState<string | null>(null);
  const [section, setSection] = useState<DashboardSection>(initialQuery.section);
  const [deepLinkJobId, setDeepLinkJobId] = useState<number | null>(initialQuery.jobId);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [jobs, setJobs] = useState<JobItem[]>([]);
  const [applications, setApplications] = useState<ApplicationItem[]>([]);
  const [profile, setProfile] = useState<ProfileData | null>(null);
  const [loading, setLoading] = useState(false);
  const [runningDiscovery, setRunningDiscovery] = useState(false);
  const [showAddModal, setShowAddModal] = useState(false);
  const [banner, setBanner] = useState<{ text: string; isError: boolean } | null>(null);

  const handleUnauthorized = useCallback(() => {
    setToken(null);
  }, []);

  const handleSignOut = useCallback(async () => {
    setToken(null);
    await logOut().catch(() => {});
  }, []);

  const notify = useCallback((text: string, isError = false) => {
    setBanner({ text, isError });
  }, []);

  useEffect(() => {
    let active = true;
    const unsubscribe = subscribeAuthState(async (user) => {
      if (!active) return;
      if (!user) {
        setToken(null);
        setAuthChecking(false);
        return;
      }
      try {
        const idToken = await user.getIdToken();
        await apiRequest<{ authenticated: boolean; email: string }>('/auth/session', {
          token: idToken,
        });
        if (!active) return;
        setAuthError('');
        setToken(idToken);
      } catch (err) {
        if (!active) return;
        setToken(null);
        setAuthError(err instanceof Error ? err.message : 'Access denied.');
        await logOut().catch(() => {});
      } finally {
        if (active) setAuthChecking(false);
      }
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  const loadAll = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    try {
      const [ovRes, jobsRes, appRes, profRes] = await Promise.all([
        apiRequest<OverviewResponse>('/overview', { token, onUnauthorized: handleUnauthorized }),
        apiRequest<{ jobs: JobItem[] }>('/jobs', { token, onUnauthorized: handleUnauthorized }),
        apiRequest<{ applications: ApplicationItem[] }>('/applications', { token, onUnauthorized: handleUnauthorized }),
        apiRequest<ProfileData>('/profile', { token, onUnauthorized: handleUnauthorized }),
      ]);
      setOverview(ovRes);
      setJobs(jobsRes.jobs);
      setApplications(appRes.applications);
      setProfile(profRes);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Failed to load workspace data.', true);
    } finally {
      setLoading(false);
    }
  }, [token, handleUnauthorized, notify]);

  useEffect(() => {
    if (token) {
      loadAll();
    }
  }, [token, loadAll]);

  async function handleRunDiscovery() {
    if (!token) return;
    setRunningDiscovery(true);
    try {
      const res = await apiRequest<{ summary: string }>('/scheduler/run', {
        method: 'POST',
        token,
        onUnauthorized: handleUnauthorized,
      });
      await loadAll();
      notify(res.summary);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Discovery run failed.', true);
    } finally {
      setRunningDiscovery(false);
    }
  }

  if (authChecking) {
    return (
      <div className="min-h-screen bg-[#09090B] flex items-center justify-center text-sm text-[#A1A1AA]">
        Loading private workspace...
      </div>
    );
  }

  if (!token) {
    return (
      <AuthGate
        initialError={authError}
        onAuthenticated={(newToken) => {
          setAuthError('');
          setToken(newToken);
        }}
      />
    );
  }

  const activeNavLabel = NAV_ITEMS.find((n) => n.id === section)?.label || 'Overview';

  return (
    <div className="min-h-screen bg-[#09090B] text-[#F4F4F5] flex">
      {/* Sidebar (Desktop) */}
      <aside className="hidden lg:flex w-64 shrink-0 flex-col border-r border-[#23252A] bg-[#0D0E11]">
        <div className="px-6 py-5 border-b border-[#23252A]">
          <p className="text-[11px] font-medium uppercase tracking-wider text-[#A1A1AA]">PRARTS Private</p>
          <h1 className="text-base font-semibold text-white mt-0.5 whitespace-nowrap">Job Assistant</h1>
        </div>

        <nav className="flex-1 p-3 space-y-1" aria-label="Dashboard sections">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = section === item.id;
            const badgeCount =
              item.id === 'approvals'
                ? overview?.stats.pendingApprovals || 0
                : item.id === 'saved'
                  ? overview?.stats.savedCount || 0
                  : 0;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setSection(item.id)}
                className={`w-full flex items-center justify-between px-3.5 py-2.5 rounded-lg text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                  active ? 'bg-[#191B21] text-white' : 'text-[#A1A1AA] hover:text-white hover:bg-[#14161B]'
                }`}
              >
                <span className="inline-flex items-center gap-2.5">
                  <Icon className={`w-4 h-4 ${active ? 'text-[#E24A1A]' : 'text-[#71717A]'}`} />
                  {item.label}
                </span>
                {badgeCount > 0 && (
                  <span className="font-mono tabular-nums text-[11px] text-[#FFD985]">{badgeCount}</span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-[#23252A] space-y-3">
          <div className="text-xs">
            <p className="font-medium text-zinc-200 truncate">{profile?.full_name || 'Pratik Hajgude'}</p>
            <p className="text-[#71717A] truncate">Approval-only assistant</p>
          </div>
          <button
            type="button"
            onClick={handleSignOut}
            className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg border border-[#27272A] text-xs font-medium text-[#D4D4D8] hover:text-white hover:bg-[#16181D] cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" />
            Lock Dashboard
          </button>
        </div>
      </aside>

      {/* Mobile Sidebar Overlay */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-40 lg:hidden flex">
          <div className="fixed inset-0 bg-black/70" onClick={() => setMobileMenuOpen(false)} />
          <aside className="relative z-10 w-64 bg-[#0D0E11] border-r border-[#23252A] flex flex-col">
            <div className="px-5 py-4 border-b border-[#23252A] flex items-center justify-between">
              <span className="text-sm font-semibold text-white">PRARTS Job Assistant</span>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                aria-label="Close navigation"
                className="p-1.5 text-[#A1A1AA] hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <nav className="flex-1 p-3 space-y-1">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = section === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setSection(item.id);
                      setMobileMenuOpen(false);
                    }}
                    className={`w-full flex items-center gap-2.5 px-3.5 py-2.5 rounded-lg text-xs font-medium cursor-pointer ${
                      active ? 'bg-[#191B21] text-white' : 'text-[#A1A1AA] hover:text-white'
                    }`}
                  >
                    <Icon className="w-4 h-4" />
                    {item.label}
                  </button>
                );
              })}
            </nav>
            <div className="p-4 border-t border-[#23252A]">
              <button
                type="button"
                onClick={handleSignOut}
                className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg border border-[#27272A] text-xs font-medium text-white"
              >
                <LogOut className="w-3.5 h-3.5" />
                Lock Dashboard
              </button>
            </div>
          </aside>
        </div>
      )}

      {/* Main Content */}
      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-14 px-5 lg:px-8 border-b border-[#23252A] flex items-center justify-between gap-4 bg-[#09090B]">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation"
              className="lg:hidden p-1.5 rounded-lg border border-[#27272A] text-zinc-200"
            >
              <Menu className="w-4 h-4" />
            </button>
            <p className="text-xs text-[#A1A1AA] truncate">
              Private Assistant <span className="mx-1.5 text-[#52525B]">/</span>{' '}
              <span className="text-white font-medium">{activeNavLabel}</span>
            </p>
          </div>
          <a
            href="/"
            className="text-xs text-[#A1A1AA] hover:text-white whitespace-nowrap shrink-0"
          >
            Public Portfolio
          </a>
        </header>

        <main className="flex-1 p-5 lg:p-8 max-w-[1400px] w-full mx-auto space-y-5">
          {banner && (
            <div
              role="status"
              className={`rounded-lg border px-4 py-2.5 text-xs flex items-center justify-between gap-3 ${
                banner.isError
                  ? 'border-red-900/60 bg-red-950/40 text-red-200'
                  : 'border-emerald-900/60 bg-emerald-950/40 text-emerald-200'
              }`}
            >
              <span>{banner.text}</span>
              <button
                type="button"
                onClick={() => setBanner(null)}
                aria-label="Dismiss message"
                className="text-current opacity-75 hover:opacity-100 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {section === 'overview' && (
            <OverviewView
              overview={overview}
              loading={loading}
              runningDiscovery={runningDiscovery}
              onRunDiscovery={handleRunDiscovery}
              onOpenAddModal={() => setShowAddModal(true)}
              onNavigate={setSection}
            />
          )}

          {section === 'analytics' && (
            <AnalyticsView
              token={token}
              onUnauthorized={handleUnauthorized}
              onNotify={notify}
            />
          )}

          {(section === 'matched' || section === 'approvals' || section === 'saved') && (
            <JobsView
              mode={section === 'approvals' ? 'approvals' : section === 'saved' ? 'saved' : 'matched'}
              token={token}
              jobs={jobs}
              applications={applications}
              profile={profile}
              initialSelectedJobId={deepLinkJobId}
              loading={loading}
              onRefresh={loadAll}
              onOpenAddModal={() => setShowAddModal(true)}
              onNavigate={(sec) => {
                setDeepLinkJobId(null);
                setSection(sec);
              }}
              onNotify={notify}
              onUnauthorized={handleUnauthorized}
            />
          )}

          {section === 'applications' && (
            <ApplicationsView
              token={token}
              applications={applications}
              profile={profile}
              loading={loading}
              onRefresh={loadAll}
              onNotify={notify}
              onUnauthorized={handleUnauthorized}
            />
          )}

          {section === 'settings' && (
            <SettingsView
              token={token}
              profile={profile}
              onRefresh={loadAll}
              onNotify={notify}
              onUnauthorized={handleUnauthorized}
            />
          )}
        </main>
      </div>

      {showAddModal && (
        <AddJobModal
          token={token}
          onClose={() => setShowAddModal(false)}
          onAdded={async (msg) => {
            setShowAddModal(false);
            await loadAll();
            notify(msg);
          }}
          onUnauthorized={handleUnauthorized}
        />
      )}
    </div>
  );
}
