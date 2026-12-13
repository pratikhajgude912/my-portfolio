import React, { useEffect, useState } from 'react';
import { Save, Send, Plus, Trash2, CheckCircle2, AlertTriangle } from 'lucide-react';
import { apiRequest } from '../api.ts';
import type {
  DiscoverySourceItem,
  IntegrationSettings,
  NotificationLogItem,
  ProfileData,
} from '../types.ts';

interface SettingsViewProps {
  token: string;
  profile: ProfileData | null;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, isError?: boolean) => void;
  onUnauthorized: () => void;
}

export function SettingsView({ token, profile, onRefresh, onNotify, onUnauthorized }: SettingsViewProps) {
  // Profile state
  const [targetRolesText, setTargetRolesText] = useState('');
  const [skillsText, setSkillsText] = useState('');
  const [toolsText, setToolsText] = useState('');
  const [locationsText, setLocationsText] = useState('');
  const [workModesText, setWorkModesText] = useState('');
  const [salaryExpectation, setSalaryExpectation] = useState('');
  const [yearsExperience, setYearsExperience] = useState(8);
  const [experienceSummary, setExperienceSummary] = useState('');
  const [educationSummary, setEducationSummary] = useState('');

  // Sources state
  const [sources, setSources] = useState<DiscoverySourceItem[]>([]);
  const [newSourceName, setNewSourceName] = useState('');
  const [newSourceType, setNewSourceType] = useState('greenhouse_api');
  const [newSourcePlatform, setNewSourcePlatform] = useState('Company Careers');
  const [newSourceUrl, setNewSourceUrl] = useState('');

  // Settings & WhatsApp state
  const [settings, setSettings] = useState<IntegrationSettings | null>(null);
  const [envStatus, setEnvStatus] = useState<{
    geminiConfigured: boolean;
    geminiCooldown?: { active: boolean; cooldownUntilIso: string; remainingSeconds: number; reason: string };
    whatsapp: { accessTokenConfigured: boolean; phoneNumberIdConfigured: boolean; ready: boolean };
    emailWebhookConfigured: boolean;
    cronSecretConfigured: boolean;
    oidcSchedulerConfigured: boolean;
    appUrlConfigured: boolean;
  } | null>(null);
  const [notifLogs, setNotifLogs] = useState<NotificationLogItem[]>([]);
  const [showAutomationSetup, setShowAutomationSetup] = useState(false);

  const [busy, setBusy] = useState(false);

  async function loadExtras() {
    const [srcRes, setRes] = await Promise.all([
      apiRequest<{ sources: DiscoverySourceItem[] }>('/sources', { token, onUnauthorized }),
      apiRequest<{
        settings: IntegrationSettings;
        envStatus: {
          geminiConfigured: boolean;
          geminiCooldown?: { active: boolean; cooldownUntilIso: string; remainingSeconds: number; reason: string };
          whatsapp: { accessTokenConfigured: boolean; phoneNumberIdConfigured: boolean; ready: boolean };
          emailWebhookConfigured: boolean;
          cronSecretConfigured: boolean;
          oidcSchedulerConfigured: boolean;
          appUrlConfigured: boolean;
        };
        notificationLogs: NotificationLogItem[];
      }>('/settings', { token, onUnauthorized }),
    ]);
    setSources(srcRes.sources);
    setSettings(setRes.settings);
    setEnvStatus(setRes.envStatus);
    setNotifLogs(setRes.notificationLogs);
  }

  useEffect(() => {
    loadExtras().catch((err) => onNotify(err instanceof Error ? err.message : 'Failed to load settings.', true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  useEffect(() => {
    if (!profile) return;
    setTargetRolesText(profile.target_roles.join(', '));
    setSkillsText(profile.skills.join(', '));
    setToolsText(profile.tools.join(', '));
    setLocationsText(profile.preferred_locations.join(', '));
    setWorkModesText(profile.work_modes.join(', '));
    setSalaryExpectation(profile.salary_expectation);
    setYearsExperience(profile.years_experience);
    setExperienceSummary(profile.experience_summary);
    setEducationSummary(profile.education_summary);
  }, [profile]);

  const splitCsv = (s: string) =>
    s
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);

  async function handleSaveProfile(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await apiRequest('/profile', {
        method: 'PUT',
        token,
        body: {
          target_roles: splitCsv(targetRolesText),
          skills: splitCsv(skillsText),
          tools: splitCsv(toolsText),
          preferred_locations: splitCsv(locationsText),
          work_modes: splitCsv(workModesText),
          salary_expectation: salaryExpectation,
          years_experience: Number(yearsExperience),
          experience_summary: experienceSummary,
          education_summary: educationSummary,
        },
        onUnauthorized,
      });
      await onRefresh();
      onNotify('Saved job profile preferences and verified experience references.');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to save profile.', true);
    } finally {
      setBusy(false);
    }
  }

  async function handleAddSource(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await apiRequest('/sources', {
        method: 'POST',
        token,
        body: {
          name: newSourceName,
          source_type: newSourceType,
          source_platform: newSourcePlatform,
          endpoint_url: newSourceUrl,
        },
        onUnauthorized,
      });
      setNewSourceName('');
      setNewSourceUrl('');
      await loadExtras();
      onNotify('Added permitted job discovery source.');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to add source.', true);
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleSource(id: number, enabled: boolean) {
    try {
      await apiRequest(`/sources/${id}`, {
        method: 'PATCH',
        token,
        body: { enabled },
        onUnauthorized,
      });
      await loadExtras();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to update source.', true);
    }
  }

  async function handleDeleteSource(id: number) {
    try {
      await apiRequest(`/sources/${id}`, {
        method: 'DELETE',
        token,
        onUnauthorized,
      });
      await loadExtras();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to delete source.', true);
    }
  }

  async function handleSaveIntegrations(e: React.FormEvent) {
    e.preventDefault();
    if (!settings) return;
    setBusy(true);
    try {
      await apiRequest('/settings', {
        method: 'PUT',
        token,
        body: settings,
        onUnauthorized,
      });
      await loadExtras();
      onNotify('Saved scheduler and WhatsApp notification settings.');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to save settings.', true);
    } finally {
      setBusy(false);
    }
  }

  async function handleSendTestWhatsApp() {
    setBusy(true);
    try {
      const res = await apiRequest<{ status: string; providerMessageId?: string; errorDetail?: string }>(
        '/notifications/test',
        { method: 'POST', token, onUnauthorized },
      );
      await loadExtras();
      if (res.status === 'sent') {
        onNotify(`WhatsApp test notification sent (ID: ${res.providerMessageId || 'ok'}).`);
      } else {
        onNotify(res.errorDetail || 'WhatsApp notification was not sent.', true);
      }
    } catch (err) {
      await loadExtras();
      onNotify(err instanceof Error ? err.message : 'WhatsApp test send failed.', true);
    } finally {
      setBusy(false);
    }
  }

  async function handleResetGeminiCooldown() {
    setBusy(true);
    try {
      await apiRequest('/settings/reset-gemini-cooldown', {
        method: 'POST',
        token,
        onUnauthorized,
      });
      await loadExtras();
      onNotify('Cleared Gemini email-webhook cooldown.');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to reset Gemini cooldown.', true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="pb-4 border-b border-[#23252A]">
        <h2 className="text-lg font-semibold text-white">Profile, Permitted Sources &amp; Integration Settings</h2>
        <p className="text-xs text-[#A1A1AA] mt-0.5">
          Keep your profile references factual and configure WhatsApp Business Cloud API and permitted job feeds. API secrets stay strictly in server environment variables.
        </p>
      </div>

      {/* 1. Profile Configuration */}
      <form onSubmit={handleSaveProfile} className="bg-[#111215] border border-[#23252A] rounded-xl p-6 space-y-4">
        <div className="flex items-center justify-between pb-3 border-b border-[#1D1F24]">
          <div>
            <h3 className="text-sm font-semibold text-white">My Job Profile &amp; Resume References</h3>
            <p className="text-xs text-[#A1A1AA] mt-0.5">
              Grounded in your PRARTS portfolio ({profile?.portfolio_url}). Never add unverified claims.
            </p>
          </div>
          <button
            type="submit"
            disabled={busy}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#E24A1A] hover:bg-[#c83f15] text-xs font-medium text-white cursor-pointer"
          >
            <Save className="w-3.5 h-3.5" />
            Save Profile
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-[#D4D4D8] mb-1.5">Target Roles (comma-separated)</label>
            <input
              type="text"
              value={targetRolesText}
              onChange={(e) => setTargetRolesText(e.target.value)}
              className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-xs text-white focus:outline-none focus:border-[#E24A1A]"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-[#D4D4D8] mb-1.5">Preferred Locations</label>
            <input
              type="text"
              value={locationsText}
              onChange={(e) => setLocationsText(e.target.value)}
              className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-xs text-white focus:outline-none focus:border-[#E24A1A]"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-[#D4D4D8] mb-1.5">Work Modes</label>
            <input
              type="text"
              value={workModesText}
              onChange={(e) => setWorkModesText(e.target.value)}
              className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-xs text-white focus:outline-none focus:border-[#E24A1A]"
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-[#D4D4D8] mb-1.5">Salary Expectations</label>
              <input
                type="text"
                value={salaryExpectation}
                onChange={(e) => setSalaryExpectation(e.target.value)}
                className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-xs text-white focus:outline-none focus:border-[#E24A1A]"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-[#D4D4D8] mb-1.5">Years Experience</label>
              <input
                type="number"
                min={0}
                max={50}
                value={yearsExperience}
                onChange={(e) => setYearsExperience(Number(e.target.value))}
                className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-xs text-white font-mono tabular-nums focus:outline-none focus:border-[#E24A1A]"
              />
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-[#D4D4D8] mb-1.5">Verified Skills</label>
            <textarea
              rows={3}
              value={skillsText}
              onChange={(e) => setSkillsText(e.target.value)}
              className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-xs text-white focus:outline-none focus:border-[#E24A1A]"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-[#D4D4D8] mb-1.5">Software &amp; Creative Tools</label>
            <textarea
              rows={3}
              value={toolsText}
              onChange={(e) => setToolsText(e.target.value)}
              className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-xs text-white focus:outline-none focus:border-[#E24A1A]"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs font-medium text-[#D4D4D8] mb-1.5">Verified Employment History Reference</label>
            <textarea
              rows={5}
              value={experienceSummary}
              onChange={(e) => setExperienceSummary(e.target.value)}
              className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-xs text-white leading-relaxed focus:outline-none focus:border-[#E24A1A]"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-[#D4D4D8] mb-1.5">Verified Education Reference</label>
            <textarea
              rows={5}
              value={educationSummary}
              onChange={(e) => setEducationSummary(e.target.value)}
              className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-xs text-white leading-relaxed focus:outline-none focus:border-[#E24A1A]"
            />
          </div>
        </div>
      </form>

      {/* 2. Permitted Job Discovery Sources */}
      <div className="bg-[#111215] border border-[#23252A] rounded-xl p-6 space-y-4">
        <div className="pb-3 border-b border-[#1D1F24]">
          <h3 className="text-sm font-semibold text-white">Permitted Job Discovery Sources</h3>
          <p className="text-xs text-[#A1A1AA] mt-0.5">
            Supports official Greenhouse/Lever APIs, public RSS/Atom/API feeds, company JSON-LD career pages, and LinkedIn/Naukri alert email webhooks. No unauthorized scraping.
          </p>
        </div>

        <div className="divide-y divide-[#1D1F24]">
          {sources.map((src) => (
            <div key={src.id} className="py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="min-w-0">
                <p className="font-medium text-white">
                  {src.name} <span className="text-[#71717A] font-normal">({src.source_platform})</span>
                </p>
                <p className="text-[#71717A] font-mono truncate max-w-xl mt-0.5">{src.endpoint_url}</p>
                {src.last_error && <p className="text-amber-400 mt-0.5">{src.last_error}</p>}
              </div>
              <div className="flex items-center gap-3 shrink-0">
                <label className="inline-flex items-center gap-1.5 cursor-pointer text-zinc-300">
                  <input
                    type="checkbox"
                    checked={src.enabled}
                    onChange={(e) => handleToggleSource(src.id, e.target.checked)}
                    className="accent-[#E24A1A]"
                  />
                  Enabled
                </label>
                {src.source_type !== 'email_alert_webhook' && (
                  <button
                    type="button"
                    onClick={() => handleDeleteSource(src.id)}
                    aria-label={`Remove ${src.name}`}
                    className="text-red-400 hover:text-red-300 p-1 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>

        <form onSubmit={handleAddSource} className="grid grid-cols-1 md:grid-cols-12 gap-2.5 pt-3 border-t border-[#1D1F24]">
          <input
            type="text"
            required
            placeholder="Source Name (e.g. Figma Greenhouse)"
            value={newSourceName}
            onChange={(e) => setNewSourceName(e.target.value)}
            className="md:col-span-3 rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-xs text-white"
          />
          <select
            value={newSourceType}
            onChange={(e) => setNewSourceType(e.target.value)}
            className="md:col-span-3 rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-xs text-white"
          >
            <option value="greenhouse_api">Greenhouse Board API</option>
            <option value="lever_api">Lever Postings API</option>
            <option value="rss_atom">RSS / Atom Feed</option>
            <option value="career_page_feed">Company Career Page (JSON-LD)</option>
          </select>
          <input
            type="url"
            required
            placeholder="https://boards-api.greenhouse.io/v1/boards/{token}/jobs?content=true"
            value={newSourceUrl}
            onChange={(e) => setNewSourceUrl(e.target.value)}
            className="md:col-span-4 rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-xs text-white font-mono"
          />
          <button
            type="submit"
            disabled={busy}
            className="md:col-span-2 inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#2E3138] bg-[#16181D] hover:bg-[#1E2128] text-xs font-medium text-white py-2 px-3 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            Add Feed
          </button>
        </form>
      </div>

      {/* 3. WhatsApp Cloud API & Scheduled Discovery */}
      {settings && (
        <form onSubmit={handleSaveIntegrations} className="bg-[#111215] border border-[#23252A] rounded-xl p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-[#1D1F24]">
            <div>
              <h3 className="text-sm font-semibold text-white">WhatsApp Business Cloud API &amp; Schedule</h3>
              <p className="text-xs text-[#A1A1AA] mt-0.5">
                Consent-gated notifications using Meta approved templates. Tokens remain strictly in server environment variables.
              </p>
            </div>
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                disabled={busy}
                onClick={handleSendTestWhatsApp}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-[#2E3138] bg-[#16181D] hover:bg-[#1E2128] text-xs font-medium text-white cursor-pointer"
              >
                <Send className="w-3.5 h-3.5" />
                Send Test WhatsApp
              </button>
              <button
                type="submit"
                disabled={busy}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-[#E24A1A] hover:bg-[#c83f15] text-xs font-medium text-white cursor-pointer"
              >
                <Save className="w-3.5 h-3.5" />
                Save Settings
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
            <div className="p-3.5 rounded-lg bg-[#09090B] border border-[#1D1F24] space-y-1.5">
              <p className="font-medium text-zinc-200">Server Credential Status (Read-Only)</p>
              <p className="flex items-center gap-1.5 text-[#A1A1AA]">
                {envStatus?.geminiConfigured ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                ) : (
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
                )}
                JOB_ASSISTANT_GEMINI_KEY: {envStatus?.geminiConfigured ? 'Configured' : 'Not set'}
              </p>
              <p className="flex items-center gap-1.5 text-[#A1A1AA]">
                {envStatus?.oidcSchedulerConfigured || envStatus?.cronSecretConfigured ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                ) : (
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
                )}
                Cloud Scheduler Auth (OIDC / Cron Secret):{' '}
                {envStatus?.oidcSchedulerConfigured
                  ? 'OIDC Configured'
                  : envStatus?.cronSecretConfigured
                    ? 'Secret Configured'
                    : 'Not set'}
              </p>
              <p className="flex items-center gap-1.5 text-[#A1A1AA]">
                {envStatus?.emailWebhookConfigured ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                ) : (
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
                )}
                JOB_ALERT_WEBHOOK_SECRET: {envStatus?.emailWebhookConfigured ? 'Configured' : 'Not set'}
              </p>
              <p className="flex items-center gap-1.5 text-[#A1A1AA]">
                {envStatus?.whatsapp.ready ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                ) : (
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
                )}
                WhatsApp Cloud API Credentials: {envStatus?.whatsapp.ready ? 'Configured' : 'Not set'}
              </p>
              {envStatus?.geminiCooldown?.active && (
                <div className="mt-2 pt-2 border-t border-[#1D1F24] space-y-1.5">
                  <p className="flex items-center gap-1.5 text-amber-400 font-medium">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    Webhook Gemini Cooldown Active until{' '}
                    {new Date(envStatus.geminiCooldown.cooldownUntilIso).toLocaleTimeString()}
                  </p>
                  {envStatus.geminiCooldown.reason && (
                    <p className="text-[#A1A1AA] text-[11px] break-words">{envStatus.geminiCooldown.reason}</p>
                  )}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleResetGeminiCooldown}
                    className="inline-flex items-center px-2.5 py-1 rounded border border-amber-500/40 bg-amber-500/10 hover:bg-amber-500/20 text-[11px] font-medium text-amber-300 cursor-pointer"
                  >
                    Reset Cooldown
                  </button>
                </div>
              )}
            </div>

            <div className="space-y-3">
              <label className="flex items-center gap-2 text-xs font-medium text-white cursor-pointer">
                <input
                  type="checkbox"
                  checked={settings.whatsapp_opt_in}
                  onChange={(e) => setSettings({ ...settings, whatsapp_opt_in: e.target.checked })}
                  className="accent-[#E24A1A]"
                />
                Consent Opt-In: Enable WhatsApp job match and approval notifications
              </label>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-[#D4D4D8] mb-1">Recipient WhatsApp (E.164)</label>
                  <input
                    type="text"
                    value={settings.whatsapp_recipient_phone}
                    onChange={(e) => setSettings({ ...settings, whatsapp_recipient_phone: e.target.value })}
                    placeholder="+919561843630"
                    className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-xs text-white font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs text-[#D4D4D8] mb-1">Auto-Prep &amp; Notify Score (%)</label>
                  <input
                    type="number"
                    min={0}
                    max={100}
                    value={settings.min_match_score_notify}
                    onChange={(e) => setSettings({ ...settings, min_match_score_notify: Number(e.target.value) })}
                    className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3 py-2 text-xs text-white font-mono tabular-nums"
                  />
                </div>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 text-xs">
            <div>
              <label className="block text-[#A1A1AA] mb-1">New Match Template</label>
              <input
                type="text"
                value={settings.whatsapp_template_new_match}
                onChange={(e) => setSettings({ ...settings, whatsapp_template_new_match: e.target.value })}
                className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-2.5 py-2 text-white font-mono"
              />
            </div>
            <div>
              <label className="block text-[#A1A1AA] mb-1">Approval Needed Template</label>
              <input
                type="text"
                value={settings.whatsapp_template_approval}
                onChange={(e) => setSettings({ ...settings, whatsapp_template_approval: e.target.value })}
                className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-2.5 py-2 text-white font-mono"
              />
            </div>
            <div>
              <label className="block text-[#A1A1AA] mb-1">Prep Ready Template</label>
              <input
                type="text"
                value={settings.whatsapp_template_prep}
                onChange={(e) => setSettings({ ...settings, whatsapp_template_prep: e.target.value })}
                className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-2.5 py-2 text-white font-mono"
              />
            </div>
            <div>
              <label className="block text-[#A1A1AA] mb-1">Status Update Template</label>
              <input
                type="text"
                value={settings.whatsapp_template_status}
                onChange={(e) => setSettings({ ...settings, whatsapp_template_status: e.target.value })}
                className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-2.5 py-2 text-white font-mono"
              />
            </div>
            <div>
              <label className="block text-[#A1A1AA] mb-1">Template Language</label>
              <input
                type="text"
                value={settings.whatsapp_template_lang}
                onChange={(e) => setSettings({ ...settings, whatsapp_template_lang: e.target.value })}
                className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-2.5 py-2 text-white font-mono"
              />
            </div>
          </div>

          <div className="pt-3 border-t border-[#1D1F24] space-y-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex flex-wrap items-center gap-4">
                <label className="inline-flex items-center gap-2 text-white cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settings.schedule_enabled}
                    onChange={(e) => setSettings({ ...settings, schedule_enabled: e.target.checked })}
                    className="accent-[#E24A1A]"
                  />
                  Cloud Scheduler Discovery Window (default 120 min / 2 hrs)
                </label>
                <div className="inline-flex items-center gap-2">
                  <span className="text-[#A1A1AA]">Every</span>
                  <input
                    type="number"
                    min={15}
                    max={1440}
                    value={settings.schedule_interval_minutes}
                    onChange={(e) => setSettings({ ...settings, schedule_interval_minutes: Number(e.target.value) })}
                    className="w-20 rounded-lg bg-[#09090B] border border-[#27272A] px-2.5 py-1.5 text-white font-mono tabular-nums"
                  />
                  <span className="text-[#A1A1AA]">minutes</span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowAutomationSetup((v) => !v)}
                className="text-xs text-[#FFD985] hover:underline cursor-pointer"
              >
                {showAutomationSetup ? 'Hide Cloud Scheduler & Gmail Forwarding Guide' : 'Show Cloud Scheduler & Gmail Forwarding Guide'}
              </button>
            </div>

            {showAutomationSetup && (
              <div className="rounded-lg bg-[#09090B] border border-[#23252A] p-4 space-y-3 text-xs text-[#D4D4D8]">
                <div>
                  <p className="font-semibold text-white">1. Google Cloud Scheduler (Every 2 Hours · Persistent)</p>
                  <p className="text-[#A1A1AA] mt-0.5">
                    Create a Cloud Scheduler HTTP job with schedule <span className="font-mono text-white">0 */2 * * *</span> targeting{' '}
                    <span className="font-mono text-white">POST {'<YOUR_PUBLISHED_URL>'}/api/job-assistant/scheduler/cron</span> using Google Cloud Service Account OIDC authentication (matching <span className="font-mono">SCHEDULER_OIDC_EMAIL</span>) or header <span className="font-mono">x-cron-secret</span>.
                  </p>
                </div>
                <div>
                  <p className="font-semibold text-white">2. Zero-Password Gmail Alert Batch Forwarding (LinkedIn &amp; Naukri · Not Activated)</p>
                  <p className="text-[#A1A1AA] mt-0.5">
                    Ready-to-use Google Apps Script for your existing Gmail account. Store <span className="font-mono text-white">WEBHOOK_URL</span> and{' '}
                    <span className="font-mono text-white">WEBHOOK_SECRET</span> in Apps Script &rarr; Project Settings &rarr; Script Properties. It bundles unprocessed alert emails into{' '}
                    <span className="font-semibold text-white">one shared batch request</span> capped at 8 Gemini calls, applies{' '}
                    <span className="font-mono text-white">JobAssistant/Processed</span> only to threads whose messages succeed, stores zero passwords, and never auto-activates or sends applications:
                  </p>
                  <pre className="mt-1.5 p-2.5 rounded bg-[#111215] border border-[#1D1F24] font-mono text-[11px] text-zinc-300 overflow-x-auto">{`function forwardJobAlerts() {
  var props = PropertiesService.getScriptProperties();
  var webhookUrl = props.getProperty('WEBHOOK_URL') || '<YOUR_PUBLISHED_URL>/api/job-assistant/ingest/email-alert-webhook';
  var webhookSecret = props.getProperty('WEBHOOK_SECRET') || '<JOB_ALERT_WEBHOOK_SECRET>';
  var labelName = 'JobAssistant/Processed';
  var label = GmailApp.getUserLabelByName(labelName) || GmailApp.createLabel(labelName);

  var q = 'in:anywhere -label:"' + labelName + '" (from:linkedin.com OR from:naukri.com) ' +
    '(subject:"job alert" OR subject:"jobs" OR subject:"saved job" OR subject:"recommended" OR subject:"complete your application" OR subject:"job opportunity" OR subject:"hiring")';

  var threads = GmailApp.search(q, 0, 15);
  var batch = [];
  var threadMap = {};
  var threadSubmittedCount = {};

  for (var t = 0; t < threads.length; t++) {
    var thread = threads[t];
    var threadId = thread.getId();
    threadMap[threadId] = thread;
    threadSubmittedCount[threadId] = 0;
    var msgs = thread.getMessages();
    for (var i = 0; i < msgs.length; i++) {
      if (batch.length >= 40) break;
      var m = msgs[i];
      var html = m.getBody() || '';
      batch.push({
        messageId: m.getId(),
        threadId: threadId,
        from: m.getFrom(),
        subject: m.getSubject(),
        html: html,
        text: html.length > 40000 ? '' : m.getPlainBody()
      });
      threadSubmittedCount[threadId] += 1;
    }
    if (batch.length >= 40) break;
  }

  if (batch.length === 0) {
    Logger.log('JobAssistant Gmail sync: no new matching emails.');
    return;
  }

  var res = UrlFetchApp.fetch(webhookUrl, {
    method: 'post',
    contentType: 'application/json',
    muteHttpExceptions: true,
    headers: { 'x-webhook-secret': webhookSecret },
    payload: JSON.stringify({ emails: batch })
  });

  var code = res.getResponseCode();
  var body = {};
  try { body = JSON.parse(res.getContentText() || '{}'); } catch (e) {}
  if (code !== 200 || !body.ok || !Array.isArray(body.emailResults)) {
    Logger.log('Batch failed HTTP ' + code + ': ' + res.getContentText());
    return;
  }

  var okCountByThread = {};
  var failedThread = {};
  body.emailResults.forEach(function(item) {
    if (!item || !item.threadId) return;
    if (item.ok) {
      okCountByThread[item.threadId] = (okCountByThread[item.threadId] || 0) + 1;
    } else {
      failedThread[item.threadId] = true;
      Logger.log('Message failed (' + item.messageId + '): ' + (item.error || 'unknown error'));
    }
  });

  Object.keys(threadMap).forEach(function(tid) {
    if (!failedThread[tid] && okCountByThread[tid] === threadSubmittedCount[tid] && threadSubmittedCount[tid] > 0) {
      threadMap[tid].addLabel(label);
    }
  });

  Logger.log('JobAssistant Gmail batch complete: emails=' + body.emailsSucceeded + '/' + body.emailsProcessed + ', inserted=' + (body.inserted || 0) + ', geminiCalls=' + (body.geminiCallsUsed || 0));
}`}</pre>
                </div>
              </div>
            )}
          </div>

          {notifLogs.length > 0 && (
            <div className="pt-3 border-t border-[#1D1F24]">
              <h4 className="text-xs font-semibold uppercase tracking-wider text-[#A1A1AA] mb-2">
                Recent WhatsApp Notification Logs
              </h4>
              <div className="space-y-2 max-h-48 overflow-y-auto text-xs">
                {notifLogs.slice(0, 8).map((log) => (
                  <div key={log.id} className="p-2.5 rounded-lg bg-[#09090B] border border-[#1D1F24] flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-zinc-200">{log.message_preview}</p>
                      {log.error_detail && <p className="text-amber-400 mt-0.5">{log.error_detail}</p>}
                    </div>
                    <span className="font-mono text-[11px] text-[#A1A1AA] shrink-0">{log.status}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </form>
      )}
    </div>
  );
}
