import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { db } from './db.ts';

const EPHEMERAL_SESSION_KEY = crypto.randomBytes(32);

function getSessionSecret(): Buffer {
  const configured = process.env.SESSION_SECRET;
  if (configured && configured.trim().length >= 16) {
    return crypto.createHash('sha256').update(configured.trim()).digest();
  }
  return EPHEMERAL_SESSION_KEY;
}

export function hashPasswordScrypt(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyPasswordScrypt(password: string, stored: string): boolean {
  const parts = stored.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hexHash] = parts;
  const expected = Buffer.from(hexHash, 'hex');
  const actual = crypto.scryptSync(password, salt, 64);
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

function constantTimeStringMatch(a: string, b: string): boolean {
  const bufA = crypto.createHash('sha256').update(a).digest();
  const bufB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(bufA, bufB);
}

export function hasConfiguredEnvPassword(): boolean {
  return Boolean(process.env.JOB_ASSISTANT_PASSWORD && process.env.JOB_ASSISTANT_PASSWORD.trim().length > 0);
}

export function hasStoredOwnerPassword(): boolean {
  const row = db.prepare('SELECT id FROM auth_config WHERE id = 1').get();
  return Boolean(row);
}

export function getAuthStatus() {
  const envConfigured = hasConfiguredEnvPassword();
  const claimed = hasStoredOwnerPassword();
  return {
    needsSetup: !envConfigured && !claimed,
    envPasswordActive: envConfigured,
    passwordConfigured: envConfigured || claimed,
  };
}

export function verifyOwnerPassword(candidate: string): boolean {
  if (!candidate) return false;
  const envPass = process.env.JOB_ASSISTANT_PASSWORD?.trim();
  if (envPass) {
    return constantTimeStringMatch(candidate, envPass);
  }
  const row = db.prepare('SELECT password_hash FROM auth_config WHERE id = 1').get() as { password_hash: string } | undefined;
  if (!row) return false;
  return verifyPasswordScrypt(candidate, row.password_hash);
}

export function claimFirstRunPassword(password: string): { ok: boolean; error?: string } {
  if (hasConfiguredEnvPassword()) {
    return { ok: false, error: 'Owner password is managed via environment configuration.' };
  }
  if (!password || password.length < 8) {
    return { ok: false, error: 'Password must be at least 8 characters long.' };
  }
  const hash = hashPasswordScrypt(password);
  const now = new Date().toISOString();
  const res = db
    .prepare('INSERT OR IGNORE INTO auth_config (id, password_hash, updated_at) VALUES (1, ?, ?)')
    .run(hash, now);
  if (res.changes === 0) {
    return { ok: false, error: 'Owner password has already been claimed. Please sign in.' };
  }
  return { ok: true };
}

export function updateOwnerPassword(currentPassword: string, newPassword: string): { ok: boolean; error?: string } {
  if (hasConfiguredEnvPassword()) {
    return { ok: false, error: 'Password is controlled by JOB_ASSISTANT_PASSWORD in server environment variables.' };
  }
  if (!verifyOwnerPassword(currentPassword)) {
    return { ok: false, error: 'Current password is incorrect.' };
  }
  if (!newPassword || newPassword.length < 8) {
    return { ok: false, error: 'New password must be at least 8 characters long.' };
  }
  const hash = hashPasswordScrypt(newPassword);
  db.prepare('UPDATE auth_config SET password_hash = ?, updated_at = ? WHERE id = 1').run(hash, new Date().toISOString());
  return { ok: true };
}

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export function createSessionToken(): { token: string; expiresAt: string } {
  const payload = {
    role: 'owner',
    iat: Date.now(),
    exp: Date.now() + SESSION_TTL_MS,
    jti: crypto.randomBytes(12).toString('hex'),
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', getSessionSecret()).update(encoded).digest('base64url');
  return {
    token: `${encoded}.${sig}`,
    expiresAt: new Date(payload.exp).toISOString(),
  };
}

export function verifySessionToken(token: string): boolean {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [encoded, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', getSessionSecret()).update(encoded).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return false;
  }
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as { role?: string; exp?: number };
    return payload.role === 'owner' && typeof payload.exp === 'number' && payload.exp > Date.now();
  } catch {
    return false;
  }
}

// Per-IP login rate limiter
const loginAttempts = new Map<string, { count: number; resetAt: number }>();

export function checkLoginRateLimit(ip: string): { allowed: boolean; retryAfterSec?: number } {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || entry.resetAt <= now) {
    return { allowed: true };
  }
  if (entry.count >= 8) {
    return { allowed: false, retryAfterSec: Math.ceil((entry.resetAt - now) / 1000) };
  }
  return { allowed: true };
}

export function recordFailedLogin(ip: string): void {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || entry.resetAt <= now) {
    loginAttempts.set(ip, { count: 1, resetAt: now + 15 * 60 * 1000 });
  } else {
    entry.count += 1;
  }
}

export function clearLoginAttempts(ip: string): void {
  loginAttempts.delete(ip);
}

export function requireOwnerAuth(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  const token = authHeader.slice(7).trim();
  if (!verifySessionToken(token)) {
    res.status(401).json({ error: 'Session expired or invalid. Please sign in again.' });
    return;
  }
  next();
}
