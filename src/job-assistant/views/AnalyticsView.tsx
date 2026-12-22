import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  Clock,
  ExternalLink,
  Globe2,
  MousePointerClick,
  RefreshCw,
  Server,
  ShieldCheck,
  TrendingUp,
  Users,
  Eye,
  FileText,
  Mail,
  MessageCircle,
  Phone,
  Link2,
} from 'lucide-react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { analyticsApiRequest, safeExternalUrl } from '../api.ts';
import { WorldMapChart, type CountryGeoMetric } from '../components/WorldMapChart.tsx';

type DateRangePreset = 'today' | '24h' | '7d' | '30d' | 'custom';
type Granularity = 'hourly' | 'daily' | 'weekly' | 'monthly';
type AnalyticsTab = 'overview' | 'geography' | 'sources' | 'pages' | 'technical';

interface GrowthPair {
  current: number;
  previous: number;
  pct: number | null;
}

interface AnalyticsDashboardData {
  window: {
    range: DateRangePreset;
    granularity: Granularity;
    start: string;
    end: string;
    prevStart: string;
    prevEnd: string;
  };
  overview: {
    totalVisits: number;
    uniqueVisitors: number;
    newVisitors: number;
    returningVisitors: number;
    totalPageViews: number;
    avgSessionDurationSec: number;
    engagedRatePct: number;
    activeVisitors: number;
    activeSessions: number;
    periodGrowth: {
      visitsPct: number | null;
      visitorsPct: number | null;
      pageViewsPct: number | null;
      durationPct: number | null;
    };
    rollingGrowth: {
      h24: GrowthPair;
      d7: GrowthPair;
      d30: GrowthPair;
    };
  };
  traffic: {
    timeseries: Array<{ key: string; label: string; visits: number; uniqueVisitors: number; pageViews: number }>;
    peakHour: { hour: number; label: string; visits: number } | null;
    peakDay: { day: string; visits: number } | null;
    hourlyDistribution: Array<{ hour: number; label: string; visits: number }>;
    weekdayDistribution: Array<{ day: string; visits: number }>;
    devices: Array<{ name: string; count: number; pct: number }>;
    browsers: Array<{ name: string; count: number; pct: number }>;
  };
  geography: {
    countries: CountryGeoMetric[];
    locations: Array<{
      countryCode: string;
      countryName: string;
      region: string;
      city: string;
      visits: number;
      uniqueVisitors: number;
      pctOfVerified: number;
    }>;
    verifiedCount: number;
    unknownCount: number;
    coveragePct: number;
  };
  sources: {
    channels: Array<{ source: string; visits: number; uniqueVisitors: number; pct: number }>;
    referralUrls: Array<{ url: string; host: string; source: string; visits: number; pct: number }>;
  };
  content: {
    pages: Array<{
      pageKey: string;
      pageLabel: string;
      views: number;
      uniqueVisitors: number;
      isCaseStudy: boolean;
      sharePct: number;
    }>;
    projects: Array<{
      pageKey: string;
      pageLabel: string;
      views: number;
      uniqueVisitors: number;
      isCaseStudy: boolean;
      sharePct: number;
    }>;
    conversions: Array<{ target: string; count: number; uniqueVisitors: number }>;
    totalPageEvents: number;
  };
  technical: {
    totalRequests: number;
    errorCount: number;
    errorRatePct: number;
    err404: number;
    err500: number;
    err504: number;
    err4xxOther: number;
    err5xxOther: number;
    apiRequests: number;
    apiErrors: number;
    avgLatencyMs: number;
    p95LatencyMs: number;
    errorSeries: Array<{ key: string; label: string; err404: number; err500: number; err504: number; other: number }>;
    recentErrors: Array<{
      id: number;
      method: string;
      path: string;
      statusCode: number;
      durationMs: number;
      category: string;
      errorKind: string;
      createdAt: string;
    }>;
    routes: Array<{
      path: string;
      method: string;
      count: number;
      errors: number;
      avgMs: number;
      p95Ms: number;
      maxMs: number;
    }>;
  };
  availability: {
    firstTrackedAt: string | null;
    totalLifetimeSessions: number;
    geoHeadersAvailable: boolean;
    geoVerifiedLifetime: number;
    privacyNotes: string[];
  };
}

const CHART_COLORS = ['#E24A1A', '#FFD985', '#60A5FA', '#34D399', '#A78BFA', '#F472B6', '#94A3B8'];

const RANGE_OPTIONS: Array<{ id: DateRangePreset; label: string }> = [
  { id: 'today', label: 'Today' },
  { id: '24h', label: 'Last 24 Hours' },
  { id: '7d', label: '7 Days' },
  { id: '30d', label: '30 Days' },
  { id: 'custom', label: 'Custom Range' },
];

const GRAN_OPTIONS: Array<{ id: Granularity; label: string }> = [
  { id: 'hourly', label: 'Hourly' },
  { id: 'daily', label: 'Daily' },
  { id: 'weekly', label: 'Weekly' },
  { id: 'monthly', label: 'Monthly' },
];

const TAB_OPTIONS: Array<{ id: AnalyticsTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'overview', label: 'Overview', icon: TrendingUp },
  { id: 'geography', label: 'Geography', icon: Globe2 },
  { id: 'sources', label: 'Traffic Sources', icon: Link2 },
  { id: 'pages', label: 'Pages & Projects', icon: MousePointerClick },
  { id: 'technical', label: 'Technical Health', icon: Server },
];

const CTA_LABELS: Record<string, { label: string; icon: React.ComponentType<{ className?: string }> }> = {
  email: { label: 'Email Clicks', icon: Mail },
  whatsapp: { label: 'WhatsApp Clicks', icon: MessageCircle },
  'whatsapp-hire-hello': { label: 'Hire Me WhatsApp', icon: MessageCircle },
  phone: { label: 'Phone Call Clicks', icon: Phone },
  linkedin: { label: 'LinkedIn Clicks', icon: ExternalLink },
  behance: { label: 'Behance Clicks', icon: ExternalLink },
  instagram: { label: 'Instagram Clicks', icon: ExternalLink },
  'contact-button-hire': { label: 'Contact / Inquire Buttons', icon: MousePointerClick },
  'hire-form-submit': { label: 'Hire Me Form Submissions', icon: FileText },
  'resume-open': { label: 'Resume Opened', icon: FileText },
  'resume-pdf': { label: 'Resume PDF Downloads', icon: FileText },
};

function formatDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0s';
  if (sec < 60) return `${Math.round(sec)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

function GrowthBadge({ pct, prefix }: { pct: number | null; prefix?: string }) {
  if (pct === null) {
    return <span className="text-[11px] font-mono text-[#71717A]">{prefix ? `${prefix} ` : ''}No prior baseline</span>;
  }
  const positive = pct >= 0;
  const Icon = positive ? ArrowUpRight : ArrowDownRight;
  return (
    <span
      className={`inline-flex items-center gap-0.5 text-[11px] font-mono tabular-nums ${
        positive ? 'text-emerald-400' : 'text-rose-400'
      }`}
    >
      <Icon className="w-3 h-3" />
      {positive ? '+' : ''}
      {pct}%{prefix ? ` ${prefix}` : ''}
    </span>
  );
}

function ChartTooltip({
  active,
  payload,
  label,
}: {
  active?: boolean;
  payload?: Array<{ name?: string; value?: number; color?: string }>;
  label?: string;
}) {
  if (!active || !payload || payload.length === 0) return null;
  return (
    <div className="rounded-lg border border-[#2F333E] bg-[#12141A]/95 px-3 py-2 text-xs shadow-xl">
      {label && <p className="font-medium text-white mb-1">{label}</p>}
      <div className="space-y-0.5">
        {payload.map((entry, idx) => (
          <div key={idx} className="flex items-center justify-between gap-4 font-mono tabular-nums text-[11px]">
            <span className="inline-flex items-center gap-1.5 text-[#D4D4D8]">
              <span className="w-2 h-2 rounded-full" style={{ background: entry.color || '#E24A1A' }} />
              {entry.name}
            </span>
            <span className="text-white font-medium">{entry.value ?? 0}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

interface AnalyticsViewProps {
  token: string;
  onUnauthorized: () => void;
  onNotify: (msg: string, isError?: boolean) => void;
}

export function AnalyticsView({ token, onUnauthorized, onNotify }: AnalyticsViewProps) {
  const [range, setRange] = useState<DateRangePreset>('7d');
  const [granularity, setGranularity] = useState<Granularity>('daily');
  const [customFrom, setCustomFrom] = useState(() => {
    const d = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
    return d.toISOString().slice(0, 10);
  });
  const [customTo, setCustomTo] = useState(() => new Date().toISOString().slice(0, 10));
  const [tab, setTab] = useState<AnalyticsTab>('overview');
  const [data, setData] = useState<AnalyticsDashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const loadAnalytics = useCallback(
    async (opts?: { silent?: boolean; overrideRange?: DateRangePreset; overrideGran?: Granularity }) => {
      const r = opts?.overrideRange ?? range;
      const g = opts?.overrideGran ?? granularity;
      if (opts?.silent) setRefreshing(true);
      else setLoading(true);
      try {
        const params = new URLSearchParams({ range: r, granularity: g });
        if (r === 'custom') {
          params.set('from', customFrom);
          params.set('to', customTo);
        }
        const res = await analyticsApiRequest<AnalyticsDashboardData>(`/dashboard?${params.toString()}`, {
          token,
          onUnauthorized,
        });
        setData(res);
      } catch (err) {
        onNotify(err instanceof Error ? err.message : 'Unable to load website analytics.', true);
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [token, range, granularity, customFrom, customTo, onUnauthorized, onNotify],
  );

  useEffect(() => {
    if (range !== 'custom') {
      loadAnalytics();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [range, granularity]);

  function selectRange(next: DateRangePreset) {
    setRange(next);
    if (next === 'today' || next === '24h') {
      setGranularity('hourly');
    } else if (next === '7d' || next === '30d') {
      if (granularity === 'hourly' || granularity === 'monthly') {
        setGranularity('daily');
      }
    }
  }

  const ov = data?.overview;
  const tech = data?.technical;

  return (
    <div className="space-y-6">
      {/* Header & Global Date Filter Bar */}
      <div className="flex flex-col xl:flex-row xl:items-end justify-between gap-4 pb-5 border-b border-[#23252A]">
        <div>
          <div className="flex items-center gap-2.5 flex-wrap">
            <h2 className="text-lg font-semibold text-white">PRARTS Website Analytics</h2>
            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border border-emerald-900/60 bg-emerald-950/40 text-[11px] font-mono tabular-nums text-emerald-300">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
              {ov?.activeVisitors ?? 0} active now
            </span>
          </div>
          <p className="text-xs text-[#A1A1AA] mt-1">
            Privacy-first real portfolio telemetry · Zero fabricated data
            {data?.availability.firstTrackedAt
              ? ` · Collecting since ${data.availability.firstTrackedAt.slice(0, 10)}`
              : ' · Ready to record live visits'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex flex-wrap items-center gap-1 p-1 rounded-lg bg-[#111215] border border-[#23252A]">
            {RANGE_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => selectRange(opt.id)}
                className={`px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                  range === opt.id ? 'bg-[#E24A1A] text-white' : 'text-[#A1A1AA] hover:text-white'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {range === 'custom' && (
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="date"
                value={customFrom}
                onChange={(e) => setCustomFrom(e.target.value)}
                aria-label="Start date"
                className="px-2.5 py-1.5 rounded-lg bg-[#111215] border border-[#2A2D36] text-xs text-white"
              />
              <span className="text-xs text-[#71717A]">to</span>
              <input
                type="date"
                value={customTo}
                onChange={(e) => setCustomTo(e.target.value)}
                aria-label="End date"
                className="px-2.5 py-1.5 rounded-lg bg-[#111215] border border-[#2A2D36] text-xs text-white"
              />
              <button
                type="button"
                onClick={() => loadAnalytics({ silent: false })}
                className="px-3 py-1.5 rounded-lg bg-[#E24A1A] hover:bg-[#c83f15] text-xs font-medium text-white cursor-pointer"
              >
                Apply
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={() => loadAnalytics({ silent: true })}
            disabled={refreshing || loading}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[#2A2D36] bg-[#111215] hover:bg-[#191B21] text-xs text-zinc-200 disabled:opacity-60 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {/* Sub-navigation Tabs */}
      <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
        {TAB_OPTIONS.map((t) => {
          const Icon = t.icon;
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-medium border transition-colors cursor-pointer whitespace-nowrap ${
                active
                  ? 'bg-[#191B21] border-[#383C47] text-white'
                  : 'bg-transparent border-transparent text-[#A1A1AA] hover:text-white hover:bg-[#111215]'
              }`}
            >
              <Icon className={`w-3.5 h-3.5 ${active ? 'text-[#E24A1A]' : 'text-[#71717A]'}`} />
              {t.label}
              {t.id === 'technical' && tech && tech.errorCount > 0 && (
                <span className="font-mono tabular-nums text-[10px] text-rose-300 bg-rose-950/60 border border-rose-900/60 px-1.5 py-0.5 rounded">
                  {tech.errorCount}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {loading && !data ? (
        <div className="space-y-4">
          <div className="grid grid-cols-2 lg:grid-cols-6 gap-3">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="h-24 rounded-xl bg-[#111215] border border-[#23252A] animate-pulse" />
            ))}
          </div>
          <div className="h-72 rounded-xl bg-[#111215] border border-[#23252A] animate-pulse" />
        </div>
      ) : !data ? (
        <div className="rounded-xl border border-[#23252A] bg-[#111215] p-8 text-center text-xs text-[#A1A1AA]">
          No analytics response loaded yet. Click Refresh to retry.
        </div>
      ) : (
        <>
          {/* Empty-state notice when brand new */}
          {data.availability.totalLifetimeSessions === 0 && (
            <div className="rounded-xl border border-[#2B2F3A] bg-[#111215] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <p className="text-xs font-medium text-white">Live tracking is active — waiting for first visitor sessions</p>
                <p className="text-[11px] text-[#A1A1AA] mt-0.5">
                  No historical website analytics existed previously, so all counters genuinely begin at zero. Open the public portfolio to generate real sessions, case-study views, and contact clicks.
                </p>
              </div>
              <a
                href="/"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#343844] bg-[#181A20] hover:bg-[#22252E] text-xs text-white whitespace-nowrap shrink-0"
              >
                Open Portfolio <ExternalLink className="w-3 h-3" />
              </a>
            </div>
          )}

          {/* TAB: OVERVIEW */}
          {tab === 'overview' && (
            <div className="space-y-5">
              {/* Primary KPI Strip */}
              <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
                <div className="rounded-xl bg-[#111215] border border-[#23252A] p-4">
                  <div className="flex items-center justify-between text-[#A1A1AA]">
                    <span className="text-xs">Total Visits</span>
                    <Activity className="w-3.5 h-3.5 text-[#E24A1A]" />
                  </div>
                  <p className="text-2xl font-semibold text-white font-mono tabular-nums mt-1.5">
                    {data.overview.totalVisits}
                  </p>
                  <div className="mt-1">
                    <GrowthBadge pct={data.overview.periodGrowth.visitsPct} prefix="vs prev" />
                  </div>
                </div>

                <div className="rounded-xl bg-[#111215] border border-[#23252A] p-4">
                  <div className="flex items-center justify-between text-[#A1A1AA]">
                    <span className="text-xs">Unique Visitors</span>
                    <Users className="w-3.5 h-3.5 text-[#FFD985]" />
                  </div>
                  <p className="text-2xl font-semibold text-white font-mono tabular-nums mt-1.5">
                    {data.overview.uniqueVisitors}
                  </p>
                  <p className="text-[11px] font-mono tabular-nums text-[#A1A1AA] mt-1">
                    {data.overview.newVisitors} new · {data.overview.returningVisitors} returning
                  </p>
                </div>

                <div className="rounded-xl bg-[#111215] border border-[#23252A] p-4">
                  <div className="flex items-center justify-between text-[#A1A1AA]">
                    <span className="text-xs">Total Page Views</span>
                    <Eye className="w-3.5 h-3.5 text-sky-400" />
                  </div>
                  <p className="text-2xl font-semibold text-white font-mono tabular-nums mt-1.5">
                    {data.overview.totalPageViews}
                  </p>
                  <div className="mt-1">
                    <GrowthBadge pct={data.overview.periodGrowth.pageViewsPct} prefix="vs prev" />
                  </div>
                </div>

                <div className="rounded-xl bg-[#111215] border border-[#23252A] p-4">
                  <div className="flex items-center justify-between text-[#A1A1AA]">
                    <span className="text-xs">Avg Session</span>
                    <Clock className="w-3.5 h-3.5 text-emerald-400" />
                  </div>
                  <p className="text-2xl font-semibold text-white font-mono tabular-nums mt-1.5">
                    {formatDuration(data.overview.avgSessionDurationSec)}
                  </p>
                  <div className="mt-1">
                    <GrowthBadge pct={data.overview.periodGrowth.durationPct} prefix="vs prev" />
                  </div>
                </div>

                <div className="rounded-xl bg-[#111215] border border-[#23252A] p-4">
                  <div className="flex items-center justify-between text-[#A1A1AA]">
                    <span className="text-xs">Engaged Rate</span>
                    <TrendingUp className="w-3.5 h-3.5 text-violet-400" />
                  </div>
                  <p className="text-2xl font-semibold text-white font-mono tabular-nums mt-1.5">
                    {data.overview.engagedRatePct}%
                  </p>
                  <p className="text-[11px] text-[#71717A] mt-1">2+ views or 30s+ duration</p>
                </div>

                <div className="rounded-xl bg-[#111215] border border-[#23252A] p-4">
                  <div className="flex items-center justify-between text-[#A1A1AA]">
                    <span className="text-xs">HTTP Errors</span>
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
                  </div>
                  <p className="text-2xl font-semibold text-white font-mono tabular-nums mt-1.5">
                    {data.technical.errorCount}
                  </p>
                  <p className="text-[11px] font-mono tabular-nums text-[#71717A] mt-1">
                    404: {data.technical.err404} · 5xx: {data.technical.err500 + data.technical.err504 + data.technical.err5xxOther}
                  </p>
                </div>
              </div>

              {/* Fixed Rolling Growth Comparison (24h, 7d, 30d) */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                {[
                  { label: 'Last 24 Hours vs Prior 24h', g: data.overview.rollingGrowth.h24 },
                  { label: 'Last 7 Days vs Prior 7d', g: data.overview.rollingGrowth.d7 },
                  { label: 'Last 30 Days vs Prior 30d', g: data.overview.rollingGrowth.d30 },
                ].map((item) => (
                  <div key={item.label} className="rounded-xl bg-[#0D0E11] border border-[#23252A] px-4 py-3 flex items-center justify-between gap-3">
                    <div>
                      <p className="text-[11px] text-[#A1A1AA]">{item.label}</p>
                      <p className="text-sm font-mono tabular-nums text-white mt-0.5">
                        {item.g.current} <span className="text-[#71717A]">vs {item.g.previous} visits</span>
                      </p>
                    </div>
                    <GrowthBadge pct={item.g.pct} />
                  </div>
                ))}
              </div>

              {/* Interactive Traffic Trend Chart */}
              <div className="rounded-xl bg-[#111215] border border-[#23252A] p-5">
                <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                  <div>
                    <h3 className="text-sm font-semibold text-white">Traffic Trend</h3>
                    <p className="text-xs text-[#71717A]">Real visits, unique visitors, and page views over time</p>
                  </div>
                  <div className="inline-flex items-center gap-1 p-1 rounded-lg bg-[#0D0E11] border border-[#23252A]">
                    {GRAN_OPTIONS.map((g) => (
                      <button
                        key={g.id}
                        type="button"
                        onClick={() => setGranularity(g.id)}
                        className={`px-2.5 py-1 rounded text-[11px] font-medium cursor-pointer transition-colors ${
                          granularity === g.id ? 'bg-[#232630] text-white' : 'text-[#A1A1AA] hover:text-white'
                        }`}
                      >
                        {g.label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="h-72 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={data.traffic.timeseries} margin={{ top: 8, right: 12, left: -16, bottom: 0 }}>
                      <defs>
                        <linearGradient id="gradVisits" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="#E24A1A" stopOpacity={0.35} />
                          <stop offset="95%" stopColor="#E24A1A" stopOpacity={0.02} />
                        </linearGradient>
                        <linearGradient id="gradViews" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="#FFD985" stopOpacity={0.28} />
                          <stop offset="95%" stopColor="#FFD985" stopOpacity={0.02} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid strokeDasharray="3 3" stroke="#1E2028" />
                      <XAxis dataKey="label" tick={{ fill: '#8E919C', fontSize: 11 }} axisLine={{ stroke: '#23252A' }} tickLine={false} />
                      <YAxis allowDecimals={false} tick={{ fill: '#8E919C', fontSize: 11 }} axisLine={false} tickLine={false} />
                      <Tooltip content={<ChartTooltip />} />
                      <Area type="monotone" dataKey="pageViews" name="Page Views" stroke="#FFD985" strokeWidth={2} fill="url(#gradViews)" />
                      <Area type="monotone" dataKey="visits" name="Visits" stroke="#E24A1A" strokeWidth={2} fill="url(#gradVisits)" />
                      <Area type="monotone" dataKey="uniqueVisitors" name="Unique Visitors" stroke="#60A5FA" strokeWidth={1.8} fill="none" />
                    </AreaChart>
                  </ResponsiveContainer>
                </div>
              </div>

              {/* Peak Visiting Hours & Days + New vs Returning */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                <div className="lg:col-span-5 rounded-xl bg-[#111215] border border-[#23252A] p-5 space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-semibold text-white">Peak Visiting Hours (IST)</h3>
                    <span className="text-[11px] font-mono text-[#FFD985]">
                      {data.traffic.peakHour ? data.traffic.peakHour.label : 'No data yet'}
                    </span>
                  </div>
                  <div className="h-44">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart data={data.traffic.hourlyDistribution} margin={{ top: 4, right: 4, left: -24, bottom: 0 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke="#1E2028" vertical={false} />
                        <XAxis dataKey="label" tick={{ fill: '#71717A', fontSize: 10 }} interval={2} axisLine={false} tickLine={false} />
                        <YAxis allowDecimals={false} tick={{ fill: '#71717A', fontSize: 10 }} axisLine={false} tickLine={false} />
                        <Tooltip content={<ChartTooltip />} />
                        <Bar dataKey="visits" name="Visits" radius={[3, 3, 0, 0]}>
                          {data.traffic.hourlyDistribution.map((entry) => (
                            <Cell
                              key={entry.hour}
                              fill={data.traffic.peakHour && entry.hour === data.traffic.peakHour.hour ? '#FFD985' : '#E24A1A'}
                            />
                          ))}
                        </Bar>
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                </div>

                <div className="lg:col-span-4 rounded-xl bg-[#111215] border border-[#23252A] p-5 space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-semibold text-white">Peak Visiting Days</h3>
                    <span className="text-[11px] font-mono text-[#FFD985]">
                      {data.traffic.peakDay ? `${data.traffic.peakDay.day} (${data.traffic.peakDay.visits})` : 'No data yet'}
                    </span>
                  </div>
                  <div className="h-44">
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart data={data.traffic.weekdayDistribution} margin={{ top: 4, right: 4, left: -24, bottom: 0 }}>
                        <CartesianGrid strokeDasharray="3 3" stroke="#1E2028" vertical={false} />
                        <XAxis dataKey="day" tick={{ fill: '#8E919C', fontSize: 11 }} axisLine={false} tickLine={false} />
                        <YAxis allowDecimals={false} tick={{ fill: '#71717A', fontSize: 10 }} axisLine={false} tickLine={false} />
                        <Tooltip content={<ChartTooltip />} />
                        <Bar dataKey="visits" name="Visits" radius={[4, 4, 0, 0]}>
                          {data.traffic.weekdayDistribution.map((entry) => (
                            <Cell
                              key={entry.day}
                              fill={data.traffic.peakDay && entry.day === data.traffic.peakDay.day ? '#FFD985' : '#3B82F6'}
                            />
                          ))}
                        </Bar>
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                </div>

                <div className="lg:col-span-3 rounded-xl bg-[#111215] border border-[#23252A] p-5 space-y-4">
                  <h3 className="text-sm font-semibold text-white">Devices &amp; Browsers</h3>
                  <div className="space-y-2.5 text-xs">
                    {data.traffic.devices.length > 0 ? (
                      data.traffic.devices.map((d) => (
                        <div key={d.name}>
                          <div className="flex justify-between text-[#D4D4D8] mb-1">
                            <span>{d.name}</span>
                            <span className="font-mono tabular-nums text-[#A1A1AA]">{d.count} ({d.pct}%)</span>
                          </div>
                          <div className="h-1.5 rounded-full bg-[#1C1F26] overflow-hidden">
                            <div className="h-full bg-[#E24A1A] rounded-full" style={{ width: `${Math.max(4, d.pct)}%` }} />
                          </div>
                        </div>
                      ))
                    ) : (
                      <p className="text-[#71717A]">No device data recorded yet.</p>
                    )}
                  </div>
                  <div className="pt-3 border-t border-[#1D1F24] space-y-1.5 text-xs">
                    {data.traffic.browsers.slice(0, 4).map((b) => (
                      <div key={b.name} className="flex justify-between text-[#A1A1AA]">
                        <span>{b.name}</span>
                        <span className="font-mono tabular-nums text-zinc-200">{b.pct}%</span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* TAB: GEOGRAPHY */}
          {tab === 'geography' && (
            <div className="space-y-5">
              <div className="rounded-xl border border-[#2A2E38] bg-[#111215] p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
                <div>
                  <p className="font-medium text-white">Location Verification Coverage: {data.geography.coveragePct}%</p>
                  <p className="text-[#A1A1AA] mt-0.5">
                    {data.geography.verifiedCount} verified sessions · {data.geography.unknownCount} sessions without proxy/CDN geo headers (shown honestly as unavailable, never estimated).
                  </p>
                </div>
                <span className="font-mono text-[11px] px-2.5 py-1 rounded border border-[#2E323D] text-[#D4D4D8]">
                  {data.availability.geoHeadersAvailable ? 'Geo headers detected' : 'Headers unavailable in current host'}
                </span>
              </div>

              <WorldMapChart countries={data.geography.countries} verifiedCount={data.geography.verifiedCount} />

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                <div className="rounded-xl bg-[#111215] border border-[#23252A] overflow-hidden">
                  <div className="px-5 py-3.5 border-b border-[#23252A]">
                    <h3 className="text-sm font-semibold text-white">Countries</h3>
                  </div>
                  {data.geography.countries.length > 0 ? (
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs">
                        <thead className="text-[#71717A] border-b border-[#1D1F24] text-left">
                          <tr>
                            <th className="px-5 py-2.5 font-medium">Country</th>
                            <th className="px-4 py-2.5 font-medium text-right">Visits</th>
                            <th className="px-4 py-2.5 font-medium text-right">Unique</th>
                            <th className="px-5 py-2.5 font-medium text-right">Share</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#1D1F24]">
                          {data.geography.countries.map((c) => (
                            <tr key={c.countryCode} className="hover:bg-[#16181D]">
                              <td className="px-5 py-2.5 text-white">
                                {c.countryName} <span className="text-[#71717A] font-mono text-[10px] ml-1">{c.countryCode}</span>
                              </td>
                              <td className="px-4 py-2.5 text-right font-mono tabular-nums text-zinc-200">{c.visits}</td>
                              <td className="px-4 py-2.5 text-right font-mono tabular-nums text-[#A1A1AA]">{c.uniqueVisitors}</td>
                              <td className="px-5 py-2.5 text-right font-mono tabular-nums text-[#FFD985]">{c.pctOfVerified}%</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <p className="p-6 text-xs text-[#71717A]">No verified country records in the selected range.</p>
                  )}
                </div>

                <div className="rounded-xl bg-[#111215] border border-[#23252A] overflow-hidden">
                  <div className="px-5 py-3.5 border-b border-[#23252A]">
                    <h3 className="text-sm font-semibold text-white">States &amp; Cities</h3>
                  </div>
                  {data.geography.locations.length > 0 ? (
                    <div className="overflow-x-auto max-h-80 overflow-y-auto">
                      <table className="w-full text-xs">
                        <thead className="text-[#71717A] border-b border-[#1D1F24] text-left">
                          <tr>
                            <th className="px-5 py-2.5 font-medium">City / Region</th>
                            <th className="px-4 py-2.5 font-medium text-right">Visits</th>
                            <th className="px-5 py-2.5 font-medium text-right">Share</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#1D1F24]">
                          {data.geography.locations.map((l, idx) => (
                            <tr key={`${l.countryCode}-${l.region}-${l.city}-${idx}`} className="hover:bg-[#16181D]">
                              <td className="px-5 py-2.5 text-white">
                                {l.city}
                                <span className="block text-[11px] text-[#71717A]">
                                  {l.region} · {l.countryName}
                                </span>
                              </td>
                              <td className="px-4 py-2.5 text-right font-mono tabular-nums text-zinc-200">{l.visits}</td>
                              <td className="px-5 py-2.5 text-right font-mono tabular-nums text-[#FFD985]">{l.pctOfVerified}%</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <p className="p-6 text-xs text-[#71717A]">No verified state or city headers available in the selected range.</p>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* TAB: TRAFFIC SOURCES */}
          {tab === 'sources' && (
            <div className="space-y-5">
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                <div className="lg:col-span-5 rounded-xl bg-[#111215] border border-[#23252A] p-5">
                  <h3 className="text-sm font-semibold text-white mb-4">Acquisition Channels</h3>
                  {data.sources.channels.length > 0 ? (
                    <div className="h-60">
                      <ResponsiveContainer width="100%" height="100%">
                        <PieChart>
                          <Pie
                            data={data.sources.channels}
                            dataKey="visits"
                            nameKey="source"
                            cx="50%"
                            cy="50%"
                            innerRadius={56}
                            outerRadius={88}
                            paddingAngle={2}
                          >
                            {data.sources.channels.map((s, idx) => (
                              <Cell key={s.source} fill={CHART_COLORS[idx % CHART_COLORS.length]} />
                            ))}
                          </Pie>
                          <Tooltip content={<ChartTooltip />} />
                        </PieChart>
                      </ResponsiveContainer>
                    </div>
                  ) : (
                    <div className="h-48 flex items-center justify-center text-xs text-[#71717A]">
                      No referral or direct visit records yet.
                    </div>
                  )}
                </div>

                <div className="lg:col-span-7 rounded-xl bg-[#111215] border border-[#23252A] overflow-hidden">
                  <div className="px-5 py-3.5 border-b border-[#23252A]">
                    <h3 className="text-sm font-semibold text-white">Sources Breakdown</h3>
                    <p className="text-[11px] text-[#71717A] mt-0.5">
                      Tracks Google, LinkedIn, Behance, Instagram, Direct, and external websites from document referrer.
                    </p>
                  </div>
                  {data.sources.channels.length > 0 ? (
                    <table className="w-full text-xs">
                      <thead className="text-[#71717A] border-b border-[#1D1F24] text-left">
                        <tr>
                          <th className="px-5 py-2.5 font-medium">Channel</th>
                          <th className="px-4 py-2.5 font-medium text-right">Visits</th>
                          <th className="px-4 py-2.5 font-medium text-right">Unique</th>
                          <th className="px-5 py-2.5 font-medium text-right">Share</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#1D1F24]">
                        {data.sources.channels.map((s, idx) => (
                          <tr key={s.source} className="hover:bg-[#16181D]">
                            <td className="px-5 py-3 text-white inline-flex items-center gap-2">
                              <span
                                className="w-2 h-2 rounded-full"
                                style={{ background: CHART_COLORS[idx % CHART_COLORS.length] }}
                              />
                              {s.source}
                            </td>
                            <td className="px-4 py-3 text-right font-mono tabular-nums text-zinc-200">{s.visits}</td>
                            <td className="px-4 py-3 text-right font-mono tabular-nums text-[#A1A1AA]">{s.uniqueVisitors}</td>
                            <td className="px-5 py-3 text-right font-mono tabular-nums text-[#FFD985]">{s.pct}%</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : (
                    <p className="p-6 text-xs text-[#71717A]">No source data recorded in this window.</p>
                  )}
                </div>
              </div>

              <div className="rounded-xl bg-[#111215] border border-[#23252A] overflow-hidden">
                <div className="px-5 py-3.5 border-b border-[#23252A]">
                  <h3 className="text-sm font-semibold text-white">Exact Referral URLs</h3>
                  <p className="text-[11px] text-[#71717A] mt-0.5">Sensitive query parameters and fragments are stripped automatically.</p>
                </div>
                {data.sources.referralUrls.length > 0 ? (
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead className="text-[#71717A] border-b border-[#1D1F24] text-left">
                        <tr>
                          <th className="px-5 py-2.5 font-medium">Channel</th>
                          <th className="px-4 py-2.5 font-medium">Referral URL</th>
                          <th className="px-4 py-2.5 font-medium text-right">Visits</th>
                          <th className="px-5 py-2.5 font-medium text-right">Share</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#1D1F24]">
                        {data.sources.referralUrls.map((r) => (
                          <tr key={r.url} className="hover:bg-[#16181D]">
                            <td className="px-5 py-2.5 text-[#FFD985] whitespace-nowrap">{r.source}</td>
                            <td className="px-4 py-2.5 max-w-md truncate">
                              <a
                                href={safeExternalUrl(r.url)}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-zinc-200 hover:text-white inline-flex items-center gap-1 truncate"
                              >
                                <span className="truncate">{r.url}</span>
                                <ExternalLink className="w-3 h-3 shrink-0 opacity-60" />
                              </a>
                            </td>
                            <td className="px-4 py-2.5 text-right font-mono tabular-nums text-white">{r.visits}</td>
                            <td className="px-5 py-2.5 text-right font-mono tabular-nums text-[#A1A1AA]">{r.pct}%</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="p-6 text-xs text-[#71717A]">
                    No external referral URLs captured yet (direct visits have no referrer header).
                  </p>
                )}
              </div>
            </div>
          )}

          {/* TAB: PAGES & PROJECTS */}
          {tab === 'pages' && (
            <div className="space-y-5">
              {/* Contact & Enquiry Actions */}
              <div>
                <h3 className="text-sm font-semibold text-white mb-3">Enquiries, Resume &amp; Outbound Clicks</h3>
                {data.content.conversions.length > 0 ? (
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
                    {data.content.conversions.map((c) => {
                      const meta = CTA_LABELS[c.target] || { label: c.target, icon: MousePointerClick };
                      const Icon = meta.icon;
                      return (
                        <div key={c.target} className="rounded-xl bg-[#111215] border border-[#23252A] p-4">
                          <div className="flex items-center justify-between text-[#A1A1AA]">
                            <span className="text-xs truncate">{meta.label}</span>
                            <Icon className="w-3.5 h-3.5 text-[#E24A1A] shrink-0" />
                          </div>
                          <p className="text-2xl font-semibold text-white font-mono tabular-nums mt-1.5">{c.count}</p>
                          <p className="text-[11px] font-mono tabular-nums text-[#71717A] mt-0.5">
                            {c.uniqueVisitors} unique visitors
                          </p>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="rounded-xl bg-[#111215] border border-[#23252A] p-5 text-xs text-[#71717A]">
                    No email, WhatsApp, phone, social media, Hire Me, or Resume PDF click events recorded in this period yet.
                  </div>
                )}
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                <div className="lg:col-span-7 rounded-xl bg-[#111215] border border-[#23252A] overflow-hidden">
                  <div className="px-5 py-3.5 border-b border-[#23252A]">
                    <h3 className="text-sm font-semibold text-white">Most Visited Pages &amp; Sections</h3>
                  </div>
                  {data.content.pages.length > 0 ? (
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs">
                        <thead className="text-[#71717A] border-b border-[#1D1F24] text-left">
                          <tr>
                            <th className="px-5 py-2.5 font-medium">Page / Section</th>
                            <th className="px-4 py-2.5 font-medium text-right">Views</th>
                            <th className="px-4 py-2.5 font-medium text-right">Unique</th>
                            <th className="px-5 py-2.5 font-medium text-right">Share</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#1D1F24]">
                          {data.content.pages.map((p) => (
                            <tr key={p.pageKey} className="hover:bg-[#16181D]">
                              <td className="px-5 py-2.5">
                                <span className="text-white font-medium">{p.pageLabel}</span>
                                <span className="block text-[10px] font-mono text-[#71717A]">{p.pageKey}</span>
                              </td>
                              <td className="px-4 py-2.5 text-right font-mono tabular-nums text-zinc-200">{p.views}</td>
                              <td className="px-4 py-2.5 text-right font-mono tabular-nums text-[#A1A1AA]">{p.uniqueVisitors}</td>
                              <td className="px-5 py-2.5 text-right font-mono tabular-nums text-[#FFD985]">{p.sharePct}%</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <p className="p-6 text-xs text-[#71717A]">No page view events recorded in this period.</p>
                  )}
                </div>

                <div className="lg:col-span-5 rounded-xl bg-[#111215] border border-[#23252A] overflow-hidden">
                  <div className="px-5 py-3.5 border-b border-[#23252A]">
                    <h3 className="text-sm font-semibold text-white">Portfolio Case Studies</h3>
                  </div>
                  {data.content.projects.length > 0 ? (
                    <div className="divide-y divide-[#1D1F24]">
                      {data.content.projects.map((p) => (
                        <div key={p.pageKey} className="px-5 py-3 flex items-center justify-between gap-3 hover:bg-[#16181D]">
                          <div className="min-w-0">
                            <p className="text-xs font-medium text-white truncate">{p.pageLabel}</p>
                            <p className="text-[10px] font-mono text-[#71717A] truncate">{p.pageKey}</p>
                          </div>
                          <div className="text-right shrink-0 font-mono tabular-nums">
                            <p className="text-xs text-[#FFD985]">{p.views} views</p>
                            <p className="text-[10px] text-[#71717A]">{p.uniqueVisitors} unique</p>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="p-6 text-xs text-[#71717A]">No individual case-study views recorded yet.</p>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* TAB: TECHNICAL HEALTH */}
          {tab === 'technical' && (
            <div className="space-y-5">
              <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3">
                {[
                  { label: 'Monitored Requests', val: data.technical.totalRequests, sub: `${data.technical.apiRequests} API calls`, cls: 'text-white' },
                  { label: 'HTTP 404 Not Found', val: data.technical.err404, sub: 'Missing routes/assets', cls: data.technical.err404 > 0 ? 'text-amber-300' : 'text-white' },
                  { label: 'HTTP 500 Server Error', val: data.technical.err500, sub: 'Unhandled exceptions', cls: data.technical.err500 > 0 ? 'text-rose-400' : 'text-white' },
                  { label: 'HTTP 504 Timeout', val: data.technical.err504, sub: 'Gateway timeouts', cls: data.technical.err504 > 0 ? 'text-rose-400' : 'text-white' },
                  { label: 'Avg / P95 Latency', val: `${data.technical.avgLatencyMs}ms`, sub: `P95: ${data.technical.p95LatencyMs}ms`, cls: 'text-emerald-300' },
                ].map((k) => (
                  <div key={k.label} className="rounded-xl bg-[#111215] border border-[#23252A] p-4">
                    <p className="text-xs text-[#A1A1AA]">{k.label}</p>
                    <p className={`text-2xl font-semibold font-mono tabular-nums mt-1.5 ${k.cls}`}>{k.val}</p>
                    <p className="text-[11px] text-[#71717A] mt-1 font-mono">{k.sub}</p>
                  </div>
                ))}
              </div>

              <div className="rounded-xl bg-[#111215] border border-[#23252A] p-5">
                <h3 className="text-sm font-semibold text-white mb-1">HTTP Error Frequency</h3>
                <p className="text-xs text-[#71717A] mb-4">Real 404, 500, 504, and other 4xx/5xx responses logged by the server</p>
                <div className="h-56">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={data.technical.errorSeries} margin={{ top: 4, right: 8, left: -20, bottom: 0 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#1E2028" vertical={false} />
                      <XAxis dataKey="label" tick={{ fill: '#8E919C', fontSize: 11 }} axisLine={false} tickLine={false} />
                      <YAxis allowDecimals={false} tick={{ fill: '#8E919C', fontSize: 11 }} axisLine={false} tickLine={false} />
                      <Tooltip content={<ChartTooltip />} />
                      <Bar dataKey="err404" stackId="a" name="404" fill="#F59E0B" />
                      <Bar dataKey="err500" stackId="a" name="500" fill="#F43F5E" />
                      <Bar dataKey="err504" stackId="a" name="504" fill="#A855F7" />
                      <Bar dataKey="other" stackId="a" name="Other 4xx/5xx" fill="#64748B" radius={[3, 3, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                <div className="lg:col-span-7 rounded-xl bg-[#111215] border border-[#23252A] overflow-hidden">
                  <div className="px-5 py-3.5 border-b border-[#23252A]">
                    <h3 className="text-sm font-semibold text-white">Recent HTTP Errors</h3>
                    <p className="text-[11px] text-[#71717A] mt-0.5">Sanitized URL paths only — query secrets, headers, and stack traces are never stored.</p>
                  </div>
                  {data.technical.recentErrors.length > 0 ? (
                    <div className="overflow-x-auto max-h-80 overflow-y-auto">
                      <table className="w-full text-xs">
                        <thead className="text-[#71717A] border-b border-[#1D1F24] text-left">
                          <tr>
                            <th className="px-4 py-2.5 font-medium">Status</th>
                            <th className="px-4 py-2.5 font-medium">Method / Path</th>
                            <th className="px-4 py-2.5 font-medium text-right">Time</th>
                            <th className="px-4 py-2.5 font-medium text-right">Timestamp</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#1D1F24]">
                          {data.technical.recentErrors.map((e) => (
                            <tr key={e.id} className="hover:bg-[#16181D]">
                              <td className="px-4 py-2.5">
                                <span
                                  className={`font-mono text-[11px] px-2 py-0.5 rounded border ${
                                    e.statusCode >= 500
                                      ? 'border-rose-900/60 bg-rose-950/50 text-rose-300'
                                      : 'border-amber-900/60 bg-amber-950/40 text-amber-300'
                                  }`}
                                >
                                  {e.statusCode}
                                </span>
                              </td>
                              <td className="px-4 py-2.5 font-mono text-[11px] text-zinc-200 max-w-xs truncate">
                                <span className="text-[#71717A] mr-1.5">{e.method}</span>
                                {e.path}
                              </td>
                              <td className="px-4 py-2.5 text-right font-mono tabular-nums text-[#A1A1AA]">{e.durationMs}ms</td>
                              <td className="px-4 py-2.5 text-right font-mono tabular-nums text-[#71717A] whitespace-nowrap">
                                {e.createdAt.slice(5, 16).replace('T', ' ')}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <p className="p-6 text-xs text-emerald-300/90">No HTTP errors recorded in the selected time range.</p>
                  )}
                </div>

                <div className="lg:col-span-5 rounded-xl bg-[#111215] border border-[#23252A] overflow-hidden">
                  <div className="px-5 py-3.5 border-b border-[#23252A]">
                    <h3 className="text-sm font-semibold text-white">API &amp; Route Performance</h3>
                  </div>
                  {data.technical.routes.length > 0 ? (
                    <div className="overflow-x-auto max-h-80 overflow-y-auto">
                      <table className="w-full text-xs">
                        <thead className="text-[#71717A] border-b border-[#1D1F24] text-left">
                          <tr>
                            <th className="px-4 py-2.5 font-medium">Route</th>
                            <th className="px-3 py-2.5 font-medium text-right">Hits</th>
                            <th className="px-3 py-2.5 font-medium text-right">Avg</th>
                            <th className="px-4 py-2.5 font-medium text-right">P95</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#1D1F24]">
                          {data.technical.routes.map((r) => (
                            <tr key={`${r.method}-${r.path}`} className="hover:bg-[#16181D]">
                              <td className="px-4 py-2.5 font-mono text-[11px] text-zinc-200 max-w-[200px] truncate">
                                <span className="text-[#71717A] mr-1">{r.method}</span>
                                {r.path}
                                {r.errors > 0 && <span className="ml-1.5 text-rose-400">({r.errors} err)</span>}
                              </td>
                              <td className="px-3 py-2.5 text-right font-mono tabular-nums text-[#A1A1AA]">{r.count}</td>
                              <td className="px-3 py-2.5 text-right font-mono tabular-nums text-zinc-200">{r.avgMs}ms</td>
                              <td className="px-4 py-2.5 text-right font-mono tabular-nums text-[#FFD985]">{r.p95Ms}ms</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <p className="p-6 text-xs text-[#71717A]">No route telemetry captured yet.</p>
                  )}
                </div>
              </div>

              <div className="rounded-xl bg-[#0D0E11] border border-[#23252A] p-4 space-y-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-white">
                  <ShieldCheck className="w-4 h-4 text-emerald-400" />
                  Privacy &amp; Diagnostics Safeguards
                </div>
                <ul className="grid grid-cols-1 md:grid-cols-2 gap-1.5 text-[11px] text-[#A1A1AA]">
                  {data.availability.privacyNotes.map((note) => (
                    <li key={note} className="flex items-start gap-2">
                      <span className="w-1 h-1 rounded-full bg-[#E24A1A] mt-1.5 shrink-0" />
                      <span>{note}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
