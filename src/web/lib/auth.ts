/**
 * Identity Platform on the client.
 *
 * Identity Platform and Firebase Authentication share one SDK and one ID-token
 * format; Identity Platform is the GCP-billed tier of the same service, and the
 * server verifies these tokens with firebase-admin. There is no second auth
 * system here.
 *
 * The config arrives at **runtime** from `/api/health`, not from `VITE_*` vars
 * baked into the bundle. On Cloud Run that difference is the whole ball game:
 * a baked bundle means changing the tenant requires a rebuild and a redeploy,
 * whereas this way it is an environment variable on the service. (A Firebase
 * web API key is a public client identifier, not a secret - access is decided
 * by Identity Platform rules and the server's token verification.)
 *
 * Everything is lazy, so a sandbox with no tenant configured still boots and
 * says so rather than white-screening on a missing key at import time.
 */

import type { Auth, User } from 'firebase/auth';

export interface FirebaseWebConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
}

let config: FirebaseWebConfig | null = null;

/** Called once, with whatever `/api/health` reported. */
export function configureAuth(next: FirebaseWebConfig | null): void {
  config = next && next.apiKey && next.authDomain && next.projectId ? next : null;
}

export function isConfigured(): boolean {
  return config !== null;
}

let authPromise: Promise<Auth> | null = null;

async function getAuthInstance(): Promise<Auth> {
  if (!config) {
    throw new Error('Identity Platform is not configured on this deployment.');
  }

  if (!authPromise) {
    const active = config;
    authPromise = (async () => {
      const { initializeApp, getApps } = await import('firebase/app');
      const { getAuth, setPersistence, browserLocalPersistence } = await import('firebase/auth');
      const app = getApps()[0] ?? initializeApp(active);
      const auth = getAuth(app);
      await setPersistence(auth, browserLocalPersistence);
      return auth;
    })();
  }

  return authPromise;
}

export async function signIn(email: string, password: string): Promise<void> {
  const auth = await getAuthInstance();
  const { signInWithEmailAndPassword } = await import('firebase/auth');
  await signInWithEmailAndPassword(auth, email, password);
}

export async function signUp(email: string, password: string): Promise<void> {
  const auth = await getAuthInstance();
  const { createUserWithEmailAndPassword } = await import('firebase/auth');
  await createUserWithEmailAndPassword(auth, email, password);
}

export async function signInWithGoogle(): Promise<void> {
  const auth = await getAuthInstance();
  const { GoogleAuthProvider, signInWithPopup } = await import('firebase/auth');
  await signInWithPopup(auth, new GoogleAuthProvider());
}

export async function signOut(): Promise<void> {
  const auth = await getAuthInstance();
  const { signOut: fbSignOut } = await import('firebase/auth');
  await fbSignOut(auth);
}

export async function watchUser(callback: (user: User | null) => void): Promise<() => void> {
  const auth = await getAuthInstance();
  const { onAuthStateChanged } = await import('firebase/auth');
  return onAuthStateChanged(auth, callback);
}

/**
 * A fresh ID token for the call about to be made.
 *
 * getIdToken refreshes on its own when the cached token is near expiry, so
 * calling it per request is correct rather than wasteful - and it stops a
 * long-open tab from silently 401-ing after an hour.
 */
export async function currentToken(): Promise<string | null> {
  if (!config) return null;
  const auth = await getAuthInstance();
  const user = auth.currentUser;
  if (!user) return null;
  return user.getIdToken();
}
