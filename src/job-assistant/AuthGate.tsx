import React, { useState } from 'react';
import { Lock, ShieldCheck, LogIn } from 'lucide-react';
import { logOut, signInWithGoogle } from '../lib/firebase.ts';
import { apiRequest } from './api.ts';

interface AuthGateProps {
  initialError?: string;
  onAuthenticated: (token: string, email: string) => void;
}

export function AuthGate({ initialError = '', onAuthenticated }: AuthGateProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(initialError);

  async function handleGoogleSignIn() {
    setError('');
    setBusy(true);
    try {
      const cred = await signInWithGoogle();
      const idToken = await cred.user.getIdToken();
      const session = await apiRequest<{ authenticated: boolean; email: string }>('/auth/session', {
        token: idToken,
      });
      onAuthenticated(idToken, session.email || cred.user.email || '');
    } catch (err) {
      await logOut().catch(() => {});
      setError(err instanceof Error ? err.message : 'Google authentication failed.');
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
            <h1 className="text-xl font-semibold text-white mt-1">AI Job Assistant</h1>
          </div>
          <div className="w-10 h-10 rounded-lg bg-[#181A1F] border border-[#2A2D34] flex items-center justify-center text-[#FFD985]">
            <Lock className="w-5 h-5" />
          </div>
        </div>

        <p className="text-sm text-[#A1A1AA] leading-relaxed mb-6">
          Private dashboard for Pratik Hajgude. Sign in with the verified PRARTS owner Google account to review matched jobs, pending approvals, and applications.
        </p>

        {(error || initialError) && (
          <div role="alert" className="mb-5 rounded-lg border border-red-900/60 bg-red-950/40 px-3.5 py-2.5 text-sm text-red-200">
            {error || initialError}
          </div>
        )}

        <button
          type="button"
          onClick={handleGoogleSignIn}
          disabled={busy}
          className="w-full inline-flex items-center justify-center gap-2 rounded-lg bg-[#E24A1A] hover:bg-[#c83f15] disabled:opacity-60 text-white text-sm font-medium py-2.5 px-4 transition-colors cursor-pointer"
        >
          <LogIn className="w-4 h-4" />
          {busy ? 'Verifying Owner Access...' : 'Sign in with Google'}
        </button>

        <div className="mt-6 pt-4 border-t border-[#23252A] flex items-center justify-between text-xs text-[#71717A]">
          <span className="inline-flex items-center gap-1.5">
            <ShieldCheck className="w-3.5 h-3.5 text-[#A1A1AA]" />
            Owner-restricted Firebase Auth
          </span>
          <span>Approval-only workflow</span>
        </div>
      </div>
    </div>
  );
}
