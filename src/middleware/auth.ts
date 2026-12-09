import type { NextFunction, Request, Response } from 'express';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { db } from '../db/index.ts';
import { users } from '../db/schema.ts';
import { adminAuth } from '../lib/firebase-admin.ts';

export interface AuthRequest extends Request {
  user?: DecodedIdToken;
}

const DEFAULT_OWNER_EMAIL = 'pratikhajgude912@gmail.com';

export function getAllowedOwnerEmails(): string[] {
  const configured = process.env['JOB_ASSISTANT_OWNER_EMAIL'] || '';
  const extra = configured
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return [...new Set([DEFAULT_OWNER_EMAIL, ...extra])];
}

export async function upsertVerifiedOwner(uid: string, email: string): Promise<void> {
  try {
    await db
      .insert(users)
      .values({ uid, email })
      .onConflictDoUpdate({
        target: users.uid,
        set: { email },
      });
  } catch (error) {
    console.error('Database user upsert failed:', error);
    throw new Error('Authentication storage update failed. Please try again later.', { cause: error });
  }
}

export const requireOwnerFirebaseAuth = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  let decoded: DecodedIdToken;
  try {
    decoded = await adminAuth.verifyIdToken(token);
  } catch (error) {
    console.error('Error verifying Firebase ID token:', error);
    res.status(401).json({ error: 'Session expired or invalid. Please sign in again.' });
    return;
  }

  const email = (decoded.email || '').trim().toLowerCase();
  const allowed = getAllowedOwnerEmails();
  if (!decoded.email_verified || !email || !allowed.includes(email)) {
    res.status(403).json({
      error: 'Access denied. Only the PRARTS portfolio owner account is permitted.',
    });
    return;
  }

  try {
    await upsertVerifiedOwner(decoded.uid, email);
    req.user = decoded;
    next();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Authentication check failed.';
    res.status(500).json({ error: message });
  }
};
