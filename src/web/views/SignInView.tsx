/** Identity Platform sign-in. Email/password, plus Google when it is enabled. */

import { useState } from 'react';
import { isConfigured, signIn, signInWithGoogle, signUp } from '../lib/auth';
import { Button, Card, Field, Input } from '../components/ui';

export function SignInView() {
  const [mode, setMode] = useState<'in' | 'up'>('in');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const configured = isConfigured();

  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (mode === 'in') await signIn(email, password);
      else await signUp(email, password);
    } catch (err) {
      setError(readableAuthError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto flex min-h-screen max-w-md flex-col justify-center px-5 py-12">
      <div className="mb-7 text-center">
        <p className="font-mono text-[11px] uppercase tracking-[0.2em] text-flame-500">JobKitchen</p>
        <h1 className="mt-2.5 text-2xl font-semibold tracking-tight text-ink-100">AI Job Application Tracker</h1>
        <p className="mt-2 text-sm leading-relaxed text-ink-500">
          Ingest postings and drafts at scale, generate letters grounded in what actually worked, and get nudged before a deadline passes.
        </p>
      </div>

      <Card className="p-6">
        {!configured ? (
          <div className="space-y-3 text-sm">
            <p className="font-medium text-ink-100">Identity Platform is not configured for this build.</p>
            <p className="text-xs leading-relaxed text-ink-500">
              Set <code className="font-mono text-flame-400">FIREBASE_API_KEY</code> and{' '}
              <code className="font-mono text-flame-400">FIREBASE_AUTH_DOMAIN</code> on the Cloud Run service — they are read at runtime, so
              no rebuild is needed. See <code className="font-mono text-flame-400">deploy/README.md</code>.
            </p>
          </div>
        ) : (
          <form onSubmit={submit} className="space-y-4">
            <Field label="Email">
              <Input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" />
            </Field>

            <Field label="Password" hint="at least 6 characters">
              <Input
                type="password"
                required
                minLength={6}
                autoComplete={mode === 'in' ? 'current-password' : 'new-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </Field>

            {error && <p className="rounded-lg border border-state-reject/30 bg-state-reject/8 px-3 py-2 text-xs text-state-reject">{error}</p>}

            <Button type="submit" variant="primary" disabled={busy} className="w-full">
              {busy ? 'Working…' : mode === 'in' ? 'Sign in' : 'Create account'}
            </Button>

            <Button onClick={() => signInWithGoogle().catch((err) => setError(readableAuthError(err)))} className="w-full">
              Continue with Google
            </Button>

            <button
              type="button"
              onClick={() => {
                setMode(mode === 'in' ? 'up' : 'in');
                setError(null);
              }}
              className="w-full text-center text-xs text-ink-500 hover:text-ink-300"
            >
              {mode === 'in' ? 'No account yet? Create one' : 'Already have an account? Sign in'}
            </button>
          </form>
        )}
      </Card>

      <p className="mt-6 text-center text-[11px] leading-relaxed text-ink-700">Created at Code Kitchen Season 01 · Track 03</p>
    </div>
  );
}

/** Identity Platform error codes are not sentences. Turn them into some. */
function readableAuthError(error: unknown): string {
  const code = (error as { code?: string })?.code ?? '';
  const map: Record<string, string> = {
    'auth/invalid-credential': 'That email and password do not match an account.',
    'auth/invalid-email': 'That does not look like an email address.',
    'auth/weak-password': 'Password must be at least 6 characters.',
    'auth/email-already-in-use': 'An account already exists for that email — sign in instead.',
    'auth/popup-closed-by-user': 'The Google sign-in window closed before finishing.',
    'auth/operation-not-allowed': 'This sign-in method is not enabled on the Identity Platform tenant yet.',
    'auth/network-request-failed': 'Could not reach Identity Platform. Check the network and the API key.',
  };
  return map[code] ?? (error instanceof Error ? error.message : 'Sign-in failed.');
}
