import React, { useState } from 'react';
import { Lock, ShieldCheck, KeyRound } from 'lucide-react';
import { apiRequest } from './api.ts';
import type { AuthStatus } from './types.ts';

interface AuthGateProps {
  authStatus: AuthStatus;
  onAuthenticated: (token: string) => void;
}

export function AuthGate({ authStatus, onAuthenticated }: AuthGateProps) {
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError('');

    if (authStatus.needsSetup) {
      if (password.length < 8) {
        setError('Please choose a password of at least 8 characters.');
        return;
      }
      if (password !== confirmPassword) {
        setError('Passwords do not match.');
        return;
      }
    } else if (!password) {
      setError('Enter your dashboard password.');
      return;
    }

    setBusy(true);
    try {
      const endpoint = authStatus.needsSetup ? '/auth/setup' : '/auth/login';
      const data = await apiRequest<{ token: string }>(endpoint, {
        method: 'POST',
        body: { password },
      });
      setPassword('');
      setConfirmPassword('');
      onAuthenticated(data.token);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-screen bg-[#09090B] flex items-center justify-center p-6">
      <div className="w-full max-w-md bg-[#111215] border border-[#23252A] rounded-xl p-8">
        <div className="flex items-center justify-between mb-6 pb-5 border-b border-[#23252A]">
          <div>
            <p className="text-xs font-medium tracking-wider uppercase text-[#A1A1AA]">PRARTS Private Workspace</p>
            <h1 className="text-xl font-semibold text-white mt-1">
              {authStatus.needsSetup ? 'Claim Owner Access' : 'AI Job Assistant'}
            </h1>
          </div>
          <div className="w-10 h-10 rounded-lg bg-[#181A1F] border border-[#2A2D34] flex items-center justify-center text-[#FFD985]">
            {authStatus.needsSetup ? <KeyRound className="w-5 h-5" /> : <Lock className="w-5 h-5" />}
          </div>
        </div>

        <p className="text-sm text-[#A1A1AA] leading-relaxed mb-6">
          {authStatus.needsSetup
            ? 'Set the private password for your PRARTS AI Job Application Assistant. This locks the dashboard for owner-only access.'
            : 'Private dashboard for Pratik Hajgude. Enter your owner password to review matched jobs, pending approvals, and applications.'}
        </p>

        {error && (
          <div role="alert" className="mb-5 rounded-lg border border-red-900/60 bg-red-950/40 px-3.5 py-2.5 text-sm text-red-200">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor="owner-pass" className="block text-xs font-medium text-[#D4D4D8] mb-1.5">
              {authStatus.needsSetup ? 'Create Owner Password (min 8 chars)' : 'Owner Password'}
            </label>
            <input
              id="owner-pass"
              type="password"
              autoComplete={authStatus.needsSetup ? 'new-password' : 'current-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3.5 py-2.5 text-sm text-white placeholder:text-[#52525B] focus:outline-none focus:border-[#E24A1A]"
              placeholder="Enter password"
              required
            />
          </div>

          {authStatus.needsSetup && (
            <div>
              <label htmlFor="owner-pass-confirm" className="block text-xs font-medium text-[#D4D4D8] mb-1.5">
                Confirm Password
              </label>
              <input
                id="owner-pass-confirm"
                type="password"
                autoComplete="new-password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                className="w-full rounded-lg bg-[#09090B] border border-[#27272A] px-3.5 py-2.5 text-sm text-white placeholder:text-[#52525B] focus:outline-none focus:border-[#E24A1A]"
                placeholder="Re-enter password"
                required
              />
            </div>
          )}

          <button
            type="submit"
            disabled={busy}
            className="w-full rounded-lg bg-[#E24A1A] hover:bg-[#c83f15] disabled:opacity-60 text-white text-sm font-medium py-2.5 px-4 transition-colors cursor-pointer"
          >
            {busy ? 'Verifying...' : authStatus.needsSetup ? 'Save Owner Password & Enter' : 'Unlock Dashboard'}
          </button>
        </form>

        <div className="mt-6 pt-4 border-t border-[#23252A] flex items-center justify-between text-xs text-[#71717A]">
          <span className="inline-flex items-center gap-1.5">
            <ShieldCheck className="w-3.5 h-3.5 text-[#A1A1AA]" />
            Session kept in memory only
          </span>
          <span>Approval-only workflow</span>
        </div>
      </div>
    </div>
  );
}
