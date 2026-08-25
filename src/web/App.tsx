/**
 * Shell and data loading.
 *
 * One `load()` refreshes everything the app shows, and every mutation calls it
 * on success. At this data size that is one round of five parallel GETs, which
 * is cheaper than the cache-invalidation bugs the alternative buys.
 */

import { useCallback, useEffect, useState } from 'react';
import type { User } from 'firebase/auth';
import type { Application, Draft, JobPostingView, Nudge } from '../shared/types';
import { apiClient, type Health, type UsageSummary } from './lib/api';
import { configureAuth, isConfigured, signOut, watchUser } from './lib/auth';
import { applyTheme, initialTheme, type Theme } from './lib/theme';
import { Badge, Button, Spinner, cx } from './components/ui';
import { DashboardView } from './views/DashboardView';
import { IngestView } from './views/IngestView';
import { InsightsView } from './views/InsightsView';
import { NudgesView } from './views/NudgesView';
import { PipelineView } from './views/PipelineView';
import { PostingsView } from './views/PostingsView';
import { ProfileView } from './views/ProfileView';
import { SignInView } from './views/SignInView';

type Tab = 'dashboard' | 'ingest' | 'postings' | 'pipeline' | 'insights' | 'nudges' | 'profile';

const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'dashboard', label: 'Dashboard' },
  { id: 'ingest', label: 'Ingest' },
  { id: 'postings', label: 'Postings' },
  { id: 'pipeline', label: 'Pipeline' },
  { id: 'insights', label: 'Insights' },
  { id: 'nudges', label: 'Nudges' },
  { id: 'profile', label: 'Profile' },
];

export function App() {
  const [health, setHealth] = useState<Health | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [tab, setTab] = useState<Tab>('dashboard');
  const [theme, setTheme] = useState<Theme>(initialTheme);

  // The theme is a document attribute, not component state that anything reads,
  // so applying it is an effect with no render consequences.
  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  const [jobs, setJobs] = useState<JobPostingView[]>([]);
  const [applications, setApplications] = useState<Application[]>([]);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [nudges, setNudges] = useState<Nudge[]>([]);
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  /*
   * Health has to land before anything else: it carries the Identity Platform
   * config the client signs in with, and it reports whether the server is
   * running with auth bypassed — which decides whether a sign-in screen is even
   * meaningful. So configure auth from the health payload, then start watching.
   */
  useEffect(() => {
    let unsubscribe: (() => void) | undefined;
    let cancelled = false;

    (async () => {
      let payload: Health | null = null;
      try {
        payload = await apiClient.health();
      } catch {
        payload = null;
      }
      if (cancelled) return;

      setHealth(payload);
      configureAuth(payload?.firebase ?? null);

      if (!isConfigured()) {
        setAuthReady(true);
        return;
      }

      try {
        unsubscribe = await watchUser((next) => {
          setUser(next);
          setAuthReady(true);
        });
      } catch {
        setAuthReady(true);
      }
    })();

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, []);

  const signedIn = Boolean(user) || health?.authBypass === true;

  const load = useCallback(async () => {
    if (!signedIn) return;
    setLoading(true);
    setLoadError(null);
    try {
      const [j, a, d, n, u] = await Promise.all([
        apiClient.jobs(),
        apiClient.applications(),
        apiClient.drafts(),
        apiClient.nudges(),
        apiClient.usage(),
      ]);
      setJobs(j);
      setApplications(a);
      setDrafts(d);
      setNudges(n);
      setUsage(u);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [signedIn]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!authReady) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <Spinner label="Starting up…" />
      </div>
    );
  }

  if (!signedIn) return <SignInView />;

  const pendingNudges = nudges.filter((n) => n.state === 'pending').length;

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-10 border-b border-ink-850 bg-ink-950/85 backdrop-blur-md">
        <div className="mx-auto flex max-w-[1400px] flex-wrap items-center gap-4 px-5 py-3">
          <div className="flex items-baseline gap-2.5">
            <span className="font-mono text-[11px] uppercase tracking-[0.2em] text-flame-500">JobKitchen</span>
            <span className="hidden text-xs text-ink-700 sm:inline">AI Job Application Tracker</span>
          </div>

          <nav className="flex flex-wrap gap-1">
            {TABS.map((entry) => (
              <button
                key={entry.id}
                type="button"
                onClick={() => setTab(entry.id)}
                className={cx(
                  'rounded-lg px-3 py-1.5 text-xs font-medium transition-colors',
                  tab === entry.id ? 'bg-ink-850 text-ink-100' : 'text-ink-500 hover:text-ink-300',
                )}
              >
                {entry.label}
                {entry.id === 'nudges' && pendingNudges > 0 && (
                  <span className="ml-1.5 rounded-full bg-flame-500 px-1.5 py-0.5 font-mono text-[10px] text-ink-950">{pendingNudges}</span>
                )}
              </button>
            ))}
          </nav>

          <div className="ml-auto flex items-center gap-3">
            {loading && <Spinner />}
            {health?.model && <Badge tone="flame">{health.model}</Badge>}
            {health?.authBypass && <Badge tone="warn">auth bypassed (dev)</Badge>}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
              title={theme === 'dark' ? 'Switch to light' : 'Switch to dark'}
              aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
            >
              {theme === 'dark' ? 'Light' : 'Dark'}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void load()}>
              Refresh
            </Button>
            {user && (
              <Button size="sm" variant="ghost" onClick={() => void signOut()}>
                Sign out
              </Button>
            )}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1400px] px-5 py-6">
        {loadError && (
          <p className="mb-5 rounded-lg border border-state-reject/30 bg-state-reject/8 px-4 py-2.5 text-xs text-state-reject">{loadError}</p>
        )}

        {tab === 'dashboard' && <DashboardView applications={applications} jobs={jobs} drafts={drafts} nudges={nudges} usage={usage} />}
        {tab === 'ingest' && <IngestView onImported={() => void load()} />}
        {tab === 'postings' && <PostingsView jobs={jobs} applications={applications} onChanged={() => void load()} />}
        {tab === 'pipeline' && <PipelineView data={{ applications, jobs, drafts }} onChanged={() => void load()} />}
        {tab === 'insights' && <InsightsView />}
        {tab === 'nudges' && <NudgesView nudges={nudges} onChanged={() => void load()} />}
        {tab === 'profile' && <ProfileView onSaved={() => void load()} />}
      </main>

      <footer className="mx-auto max-w-[1400px] px-5 pb-8 pt-2">
        <p className="text-[11px] text-ink-700">
          Created at Code Kitchen Season 01 · Track 03 · Cloud Run + Firestore + Identity Platform + Vertex AI + Cloud Scheduler
          {health?.region ? ` · ${health.region}` : ''}
        </p>
      </footer>
    </div>
  );
}
