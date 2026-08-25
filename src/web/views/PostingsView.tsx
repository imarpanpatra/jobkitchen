/**
 * The ingested postings, with the Gemini analysis pass and "track this" action.
 *
 * Analysis is opt-in and cached. Running it automatically on import would spend
 * credits on postings the user may never pursue, and in a metered sandbox that
 * is somebody else's money.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type { Application, JobPostingView, SkillMatch } from '../../shared/types';
import { apiClient, ApiError } from '../lib/api';
import { Badge, Button, Card, CardHeader, Empty, Spinner, cx } from '../components/ui';

export function PostingsView({
  jobs,
  applications,
  onChanged,
}: {
  jobs: JobPostingView[];
  applications: Application[];
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  /* Set on unmount so an in-flight batch poll stops instead of running on. */
  const unmounted = useRef(false);
  useEffect(() => {
    unmounted.current = false;
    return () => {
      unmounted.current = true;
    };
  }, []);

  const trackedJobIds = useMemo(() => new Set(applications.map((a) => a.jobId).filter(Boolean) as string[]), [applications]);
  const unanalysed = jobs.filter((j) => !j.analysis).length;

  async function analyse(job: JobPostingView): Promise<void> {
    setBusy(job.id);
    setError(null);
    try {
      await apiClient.analyseJob(job.id);
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  /**
   * Kick off the bulk pass.
   *
   * Normally this returns immediately with a batch id — the work is on Pub/Sub —
   * so the button hands off to a poller rather than holding the request open for
   * however long twenty Gemini calls take. The synchronous shape is still
   * handled, because a deployment with no topic configured falls back to it.
   */
  async function analyseAll(): Promise<void> {
    setBulkBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await apiClient.analyseAll();

      if (result.mode === 'sync') {
        setNotice(
          `Analysed ${result.analysed} posting(s) for $${result.costUsd.toFixed(5)}` +
            (result.failed > 0 ? ` · ${result.failed} failed` : '') +
            (result.remaining > 0 ? ` · ${result.remaining} still queued` : ''),
        );
        onChanged();
        setBulkBusy(false);
        return;
      }

      setNotice(`Queued ${result.queued} posting(s) on Pub/Sub — analysing in the background.`);
      await pollBatch(result.batchId);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
      setBulkBusy(false);
    }
  }

  /**
   * Poll a batch to completion.
   *
   * Bounded rather than open-ended: a stuck batch should stop the spinner and
   * say so, not leave the button disabled forever. Each poll refreshes the list
   * too, so postings appear as they finish instead of all at the end.
   */
  async function pollBatch(batchId: string): Promise<void> {
    const DEADLINE_MS = 5 * 60_000;
    const INTERVAL_MS = 2_000;
    const startedAt = Date.now();

    try {
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, INTERVAL_MS));

        // Switching tabs unmounts this view. Without this the loop would keep
        // polling and calling onChanged() for the full five minutes, against a
        // component nobody is looking at.
        if (unmounted.current) return;

        const progress = await apiClient.batch(batchId);
        if (unmounted.current) return;
        onChanged();

        if (progress.complete) {
          setNotice(
            `Analysed ${progress.done} of ${progress.total} posting(s)` +
              (progress.failed > 0 ? ` · ${progress.failed} failed` : ''),
          );
          return;
        }

        setNotice(`Analysing… ${progress.done}/${progress.total} done, ${progress.queued + progress.running} to go.`);

        if (Date.now() - startedAt > DEADLINE_MS) {
          setNotice(`Still running: ${progress.done}/${progress.total} done. Refresh to check again.`);
          return;
        }
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBulkBusy(false);
    }
  }

  async function track(job: JobPostingView): Promise<void> {
    setBusy(job.id);
    setError(null);
    try {
      await apiClient.createApplication({ jobId: job.id });
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  if (jobs.length === 0) {
    return <Empty title="No postings ingested yet." hint="Head to the Ingest tab and load the evaluation dataset." />;
  }

  return (
    <Card>
      <CardHeader
        title={`${jobs.length} posting(s)`}
        subtitle="Ingested from the evaluation dataset. Analysis extracts role, company, location, seniority and skills from the free-text description."
        action={
          unanalysed > 0 ? (
            <Button size="sm" onClick={analyseAll} disabled={bulkBusy}>
              {bulkBusy ? 'Analysing…' : `Analyse all ${unanalysed}`}
            </Button>
          ) : (
            <Badge tone="good">all analysed</Badge>
          )
        }
      />

      {error && <p className="border-b border-state-reject/25 bg-state-reject/8 px-5 py-2.5 text-xs text-state-reject">{error}</p>}
      {notice && <p className="border-b border-ink-800 bg-ink-850/60 px-5 py-2.5 text-xs text-ink-300">{notice}</p>}

      <ul className="divide-y divide-ink-850">
        {jobs.map((job) => {
          const tracked = trackedJobIds.has(job.id);
          return (
            <li key={job.id} className="flex flex-wrap items-start gap-4 px-5 py-4">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-[11px] text-ink-700">#{job.sourceId}</span>
                  <p className="text-sm font-medium text-ink-100">{job.analysis?.role ?? job.description}</p>
                </div>

                {job.analysis && <p className="mt-1 text-xs leading-relaxed text-ink-500">{job.analysis.summary}</p>}

                <div className="mt-2 flex flex-wrap gap-1.5">
                  <Badge>{job.type}</Badge>
                  {job.openTo && <Badge tone={isClosingSoon(job.openTo) ? 'warn' : 'neutral'}>closes {job.openTo}</Badge>}
                  {job.analysis?.company && <Badge>{job.analysis.company}</Badge>}
                  {job.analysis?.location && <Badge>{job.analysis.location}</Badge>}
                  {job.analysis?.skills.slice(0, 5).map((skill) => (
                    <Badge key={skill}>{skill}</Badge>
                  ))}
                </div>

                <MatchSummary match={job.match} />
              </div>

              <div className={cx('flex shrink-0 items-center gap-2')}>
                {busy === job.id && <Spinner />}
                {!job.analysis && (
                  <Button size="sm" variant="ghost" onClick={() => analyse(job)} disabled={busy === job.id}>
                    Analyse
                  </Button>
                )}
                {tracked ? (
                  <Badge tone="good">tracked</Badge>
                ) : (
                  <Button size="sm" onClick={() => track(job)} disabled={busy === job.id}>
                    Track
                  </Button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

/**
 * The match score and the skills behind it.
 *
 * An unscored posting renders its reason rather than a 0% bar: "not analysed
 * yet" and "you match none of these" are different facts and must not look the
 * same. The bar is accompanied by the raw counts for the same reason the ingest
 * report shows its repairs — a number nobody can check is not worth much.
 */
function MatchSummary({ match }: { match: SkillMatch }) {
  if (match.score === null) {
    return match.reason ? <p className="mt-2 text-[11px] text-ink-700">{match.reason}</p> : null;
  }

  const tone = match.score >= 70 ? 'bg-state-offer' : match.score >= 40 ? 'bg-state-interview' : 'bg-state-reject';

  return (
    <div className="mt-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-[10px] uppercase tracking-wider text-ink-700">match</span>
        <div
          className="h-1.5 w-24 overflow-hidden rounded-full bg-ink-850"
          role="progressbar"
          aria-valuenow={match.score}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label="Skill match"
        >
          <div className={cx('h-full rounded-full', tone)} style={{ width: `${match.score}%` }} />
        </div>
        <span className="font-mono text-[11px] text-ink-300">{match.score}%</span>
        <span className="text-[11px] text-ink-700">
          {match.matched.length} of {match.requiredCount} skills
        </span>
      </div>

      {match.missing.length > 0 && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-ink-700">gaps</span>
          {match.missing.map((skill) => (
            <Badge key={skill} tone="warn">
              {skill}
            </Badge>
          ))}
        </div>
      )}

      {match.reason && <p className="mt-1.5 text-[11px] text-ink-700">{match.reason}</p>}
    </div>
  );
}

function isClosingSoon(date: string): boolean {
  const days = (Date.parse(`${date}T23:59:59Z`) - Date.now()) / 86_400_000;
  return days >= 0 && days <= 7;
}
