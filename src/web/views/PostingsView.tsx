/**
 * The ingested postings, with the Gemini analysis pass and "track this" action.
 *
 * Analysis is opt-in and cached. Running it automatically on import would spend
 * credits on postings the user may never pursue, and in a metered sandbox that
 * is somebody else's money.
 */

import { useMemo, useState } from 'react';
import type { Application, JobPosting } from '../../shared/types';
import { apiClient, ApiError } from '../lib/api';
import { Badge, Button, Card, CardHeader, Empty, Spinner, cx } from '../components/ui';

export function PostingsView({
  jobs,
  applications,
  onChanged,
}: {
  jobs: JobPosting[];
  applications: Application[];
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const trackedJobIds = useMemo(() => new Set(applications.map((a) => a.jobId).filter(Boolean) as string[]), [applications]);
  const unanalysed = jobs.filter((j) => !j.analysis).length;

  async function analyse(job: JobPosting): Promise<void> {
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

  async function analyseAll(): Promise<void> {
    setBulkBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await apiClient.analyseAll();
      setNotice(
        `Analysed ${result.analysed} posting(s) for $${result.costUsd.toFixed(5)}` +
          (result.failed > 0 ? ` · ${result.failed} failed` : '') +
          (result.remaining > 0 ? ` · ${result.remaining} still queued` : ''),
      );
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBulkBusy(false);
    }
  }

  async function track(job: JobPosting): Promise<void> {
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

function isClosingSoon(date: string): boolean {
  const days = (Date.parse(`${date}T23:59:59Z`) - Date.now()) / 86_400_000;
  return days >= 0 && days <= 7;
}
