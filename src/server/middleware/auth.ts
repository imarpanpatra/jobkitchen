/**
 * Identity Platform authentication.
 *
 * Every data route is owner-scoped: the uid from the verified ID token becomes
 * the `ownerId` on every read and write, and there is no route anywhere that
 * accepts an ownerId from the client. That is the whole access-control story,
 * and it is deliberately boring.
 *
 * DEV_AUTH_BYPASS exists so the app runs against the Firestore emulator with no
 * Identity Platform tenant. It refuses to activate when NODE_ENV is production,
 * so it cannot be the reason a deployed build is open.
 */

import type { NextFunction, Request, Response } from 'express';
import { cert, getApps, initializeApp, applicationDefault } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

export interface AuthedRequest extends Request {
  uid?: string;
  userEmail?: string;
}

let initialised = false;

function ensureAdmin(): void {
  if (initialised || getApps().length > 0) {
    initialised = true;
    return;
  }

  const projectId = process.env.GOOGLE_CLOUD_PROJECT ?? process.env.GCLOUD_PROJECT;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;

  initializeApp({
    credential: raw ? cert(JSON.parse(raw)) : applicationDefault(),
    ...(projectId ? { projectId } : {}),
  });

  initialised = true;
}

export function devBypassEnabled(): boolean {
  return process.env.DEV_AUTH_BYPASS === '1' && process.env.NODE_ENV !== 'production';
}

export async function requireUser(req: AuthedRequest, res: Response, next: NextFunction): Promise<void> {
  if (devBypassEnabled()) {
    req.uid = process.env.DEV_UID ?? 'dev-user';
    req.userEmail = process.env.DEV_EMAIL ?? 'dev@localhost';
    next();
    return;
  }

  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';

  if (token === '') {
    res.status(401).json({ error: 'unauthenticated', message: 'Send an Identity Platform ID token as "Authorization: Bearer <token>".' });
    return;
  }

  try {
    ensureAdmin();
    const decoded = await getAuth().verifyIdToken(token);
    req.uid = decoded.uid;
    req.userEmail = decoded.email ?? undefined;
    next();
  } catch (error) {
    res.status(401).json({
      error: 'invalid_token',
      message: error instanceof Error ? error.message : 'ID token could not be verified',
    });
  }
}

/** The uid, or a thrown 500 - routes past requireUser always have one. */
export function uidOf(req: AuthedRequest): string {
  if (!req.uid) throw new Error('requireUser did not run before this handler');
  return req.uid;
}
