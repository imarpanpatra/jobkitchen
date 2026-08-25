/**
 * The ingest console.
 *
 * This screen exists to make the pipeline's verdict legible. Every row of the
 * uploaded dataset appears with its outcome, the reason code behind it, and any
 * repair the parser had to apply - because "12 rows imported" is a claim, and a
 * per-row table is evidence.
 *
 * Dry run is the default. Validating a dataset should not be a destructive act.
 */

import { useEffect, useState } from 'react';
import type { CombinedIngestReport, DatasetKind, IngestReport, RowOutcome, RowReport } from '../../shared/types';
import { apiClient, ApiError, type SampleListing } from '../lib/api';
import { Badge, Button, Card, CardHeader, Empty, Field, Spinner, Textarea, cx } from '../components/ui';

const OUTCOME_TONE: Record<RowOutcome, string> = {
  created: 'text-state-offer',
  updated: 'text-state-applied',
  unchanged: 'text-ink-500',
  quarantined: 'text-state-interview',
  rejected: 'text-state-reject',
};

const OUTCOME_LABEL: Record<RowOutcome, string> = {
  created: 'created',
  updated: 'updated',
  unchanged: 'unchanged',
  quarantined: 'quarantined',
  rejected: 'rejected',
};

export function IngestView({ onImported }: { onImported: () => void }) {
  const [postings, setPostings] = useState('');
  const [drafts, setDrafts] = useState('');
  const [dryRun, setDryRun] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<CombinedIngestReport | null>(null);
  const [samples, setSamples] = useState<SampleListing[]>([]);

  // The datasets ship with the deployment, so the live app can demonstrate the
  // pipeline without anyone having to find a CSV first.
  useEffect(() => {
    apiClient
      .samples()
      .then((list) => setSamples(list.filter((s) => s.available)))
      .catch(() => setSamples([]));
  }, []);

  async function readFile(file: File, setter: (value: string) => void): Promise<void> {
    setter(await file.text());
  }

  async function loadPair(ids: string[]): Promise<void> {
    setBusy(true);
    setError(null);
    setReport(null);
    try {
      const loaded = await Promise.all(ids.map((id) => apiClient.sample(id)));
      for (const item of loaded) {
        if (item.kind === 'job_postings') setPostings(item.text);
        else setDrafts(item.text);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function run(): Promise<void> {
    const datasets: Array<{ kind: DatasetKind; text: string }> = [];
    if (postings.trim()) datasets.push({ kind: 'job_postings', text: postings });
    if (drafts.trim()) datasets.push({ kind: 'drafts', text: drafts });

    if (datasets.length === 0) {
      setError('Paste or upload at least one dataset first.');
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const result = await apiClient.ingest(datasets, dryRun);
      setReport(result);
      if (!dryRun) onImported();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      <Card>
        <CardHeader
          title="Ingest evaluation datasets"
          subtitle="Job postings and their cover letters / follow-up emails, in the schema from the brief. CSV, TSV, JSON and JSONL are all accepted."
        />

        {samples.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-b border-ink-800 px-5 py-3">
            <span className="mr-1 text-[11px] uppercase tracking-wider text-ink-500">Bundled</span>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => loadPair(['postings', 'drafts'])}>
              Evaluation dataset
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => loadPair(['edge-postings', 'edge-drafts'])}>
              Hostile dataset
            </Button>
            <span className="text-[11px] text-ink-700">
              the hostile set is 27 rows of malformed input - every one gets a verdict rather than a stack trace
            </span>
          </div>
        )}

        <div className="grid gap-5 p-5 lg:grid-cols-2">
          <Field label="Job postings" hint="<id>, <from>, <to>, <type>, <description>">
            <Textarea
              rows={8}
              value={postings}
              onChange={(e) => setPostings(e.target.value)}
              placeholder="1, 2026-06-01, 2026-06-30, full-time, Senior Backend Engineer - Python, Bengaluru"
            />
            <FileButton label="Upload postings file" onFile={(f) => readFile(f, setPostings)} />
          </Field>

          <Field label="Cover letters & email drafts" hint="<id>, <jobId>, <type>, <contents>, <status>">
            <Textarea
              rows={8}
              value={drafts}
              onChange={(e) => setDrafts(e.target.value)}
              placeholder={'1, 1, cover_letter, "Dear Hiring Manager - I\'m applying for...", draft'}
            />
            <FileButton label="Upload drafts file" onFile={(f) => readFile(f, setDrafts)} />
          </Field>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-ink-800 px-5 py-4">
          <label className="flex cursor-pointer items-center gap-2.5 text-xs text-ink-300">
            <input type="checkbox" checked={dryRun} onChange={(e) => setDryRun(e.target.checked)} className="h-3.5 w-3.5 accent-flame-500" />
            Dry run - parse, resolve references and report, but write nothing
          </label>

          <div className="flex items-center gap-3">
            {busy && <Spinner label={dryRun ? 'validating…' : 'importing…'} />}
            <Button variant="primary" onClick={run} disabled={busy}>
              {dryRun ? 'Validate dataset' : 'Import dataset'}
            </Button>
          </div>
        </div>

        {error && <p className="border-t border-state-reject/25 bg-state-reject/8 px-5 py-3 text-xs text-state-reject">{error}</p>}
      </Card>

      {report && <ReportPanel report={report} />}
    </div>
  );
}

function FileButton({ label, onFile }: { label: string; onFile: (file: File) => void }) {
  return (
    <label className="mt-2 inline-flex cursor-pointer items-center gap-2 text-[11px] text-ink-500 hover:text-ink-300">
      <input
        type="file"
        accept=".csv,.tsv,.txt,.json,.jsonl"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) onFile(file);
          e.target.value = '';
        }}
      />
      <span className="rounded border border-ink-800 px-2 py-1">{label}</span>
    </label>
  );
}

function ReportPanel({ report }: { report: CombinedIngestReport }) {
  const written = report.reports.reduce((sum, r) => sum + r.writes, 0);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2.5">
        {report.dryRun ? <Badge tone="warn">dry run - nothing written</Badge> : <Badge tone="good">{written} document(s) written</Badge>}
        <Badge>{report.durationMs} ms end to end</Badge>
      </div>

      {report.reports.map((section) => (
        <DatasetReport key={section.datasetKind} report={section} />
      ))}

      {report.derived.created > 0 && (
        <Card>
          <CardHeader
            title={`${report.derived.created} application(s) derived`}
            subtitle="A posting that carries drafts was pursued. Each is recorded with by: 'ingest' and the evidence behind it, so an inferred application is never mistaken for one you logged."
          />
          <ul className="divide-y divide-ink-850">
            {report.derived.details.map((detail, index) => (
              <li key={index} className="px-5 py-2.5 font-mono text-[11px] text-ink-300">
                {detail}
              </li>
            ))}
          </ul>
          {report.derived.skipped > 0 && (
            <p className="border-t border-ink-850 px-5 py-2.5 text-[11px] text-ink-500">
              {report.derived.skipped} posting(s) already tracked - skipped.
            </p>
          )}
        </Card>
      )}
    </div>
  );
}

function DatasetReport({ report }: { report: IngestReport }) {
  const [filter, setFilter] = useState<RowOutcome | 'all'>('all');

  const counts = report.totals;
  const rows = filter === 'all' ? report.rows : report.rows.filter((r) => r.outcome === filter);
  const repaired = report.rows.filter((r) => r.repairs.length > 0).length;

  return (
    <Card>
      <CardHeader
        title={report.datasetKind === 'job_postings' ? 'Job postings' : 'Cover letters & email drafts'}
        subtitle={`${counts.rows} row(s) · detected ${report.format.toUpperCase()} · ${report.durationMs} ms`}
      />

      <div className="flex flex-wrap gap-2 border-b border-ink-800 px-5 py-3">
        <FilterChip label={`all ${counts.rows}`} active={filter === 'all'} onClick={() => setFilter('all')} />
        {(['created', 'updated', 'unchanged', 'quarantined', 'rejected'] as RowOutcome[])
          .filter((outcome) => counts[outcome] > 0)
          .map((outcome) => (
            <FilterChip
              key={outcome}
              label={`${OUTCOME_LABEL[outcome]} ${counts[outcome]}`}
              active={filter === outcome}
              tone={OUTCOME_TONE[outcome]}
              onClick={() => setFilter(outcome)}
            />
          ))}
        {repaired > 0 && <span className="ml-auto self-center text-[11px] text-ink-500">{repaired} row(s) needed repair</span>}
      </div>

      {rows.length === 0 ? (
        <Empty title="No rows in this category." />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-left text-xs">
            <thead>
              <tr className="border-b border-ink-800 text-[11px] uppercase tracking-wider text-ink-500">
                <th className="px-5 py-2.5 font-medium">Line</th>
                <th className="px-3 py-2.5 font-medium">id</th>
                <th className="px-3 py-2.5 font-medium">Outcome</th>
                <th className="px-3 py-2.5 font-medium">What happened</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <RowLine key={`${row.line}-${row.sourceId}`} row={row} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function RowLine({ row }: { row: RowReport }) {
  return (
    <tr className="border-b border-ink-850/70 align-top last:border-0">
      <td className="px-5 py-2.5 font-mono text-ink-500">{row.line}</td>
      <td className="px-3 py-2.5 font-mono text-ink-300">{row.sourceId ?? '-'}</td>
      <td className={cx('px-3 py-2.5 font-medium', OUTCOME_TONE[row.outcome])}>{OUTCOME_LABEL[row.outcome]}</td>
      <td className="px-3 py-2.5 text-ink-300">
        {row.detail && (
          <p>
            {row.reason && <span className="mr-1.5 font-mono text-[11px] text-ink-500">{row.reason}</span>}
            {row.detail}
          </p>
        )}
        {row.repairs.length > 0 && (
          <ul className="mt-1 space-y-0.5">
            {row.repairs.map((repair, index) => (
              <li key={index} className="text-[11px] leading-relaxed text-state-interview/85">
                repaired: {repair}
              </li>
            ))}
          </ul>
        )}
        {!row.detail && row.repairs.length === 0 && <span className="text-ink-700">clean</span>}
      </td>
    </tr>
  );
}

function FilterChip({ label, active, onClick, tone }: { label: string; active: boolean; onClick: () => void; tone?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cx(
        'rounded-md border px-2 py-1 text-[11px] font-medium transition-colors',
        active ? 'border-flame-500/50 bg-flame-500/10 text-flame-400' : cx('border-ink-800 bg-ink-850 hover:border-ink-700', tone ?? 'text-ink-300'),
      )}
    >
      {label}
    </button>
  );
}
