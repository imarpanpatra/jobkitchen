/**
 * The pipeline board plus the detail drawer.
 *
 * Status moves are offered as buttons rather than a free dropdown, and only the
 * legal ones render - the server would refuse the rest with a 409 anyway, so
 * showing them would be an invitation to an error message.
 */

import { useMemo, useState } from 'react';
import type { Application, ApplicationStatus, Draft, DraftType, JobPosting } from '../../shared/types';
import { apiClient, ApiError } from '../lib/api';
import { Badge, Button, Card, CardHeader, Empty, Spinner, StatusPill, cx } from '../components/ui';

const COLUMNS: ApplicationStatus[] = ['Applied', 'Interview', 'Offer', 'Reject'];

const NEXT_MOVES: Record<ApplicationStatus, ApplicationStatus[]> = {
  Applied: ['Interview', 'Offer', 'Reject'],
  Interview: ['Interview', 'Offer', 'Reject'],
  Offer: ['Reject'],
  Reject: [],
};

export interface PipelineData {
  applications: Application[];
  jobs: JobPosting[];
  drafts: Draft[];
}

export function PipelineView({ data, onChanged }: { data: PipelineData; onChanged: () => void }) {
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const jobsById = useMemo(() => new Map(data.jobs.map((j) => [j.id, j])), [data.jobs]);
  const application = data.applications.find((a) => a.id === selected) ?? null;

  async function move(app: Application, status: ApplicationStatus): Promise<void> {
    setError(null);
    try {
      await apiClient.moveApplication(app.id, status);
      onChanged();
    } catch (err) {
      // A 409 carries the state machine's own explanation. Show it verbatim.
      setError(err instanceof ApiError ? err.message : String(err));
    }
  }

  if (data.applications.length === 0) {
    return (
      <Empty
        title="Nothing in the pipeline yet."
        hint="Import the evaluation datasets on the Ingest tab, then track a posting from the Postings list to start following it through Applied → Interview → Offer."
      />
    );
  }

  return (
    <div className="space-y-4">
      {error && <p className="rounded-lg border border-state-reject/30 bg-state-reject/8 px-4 py-2.5 text-xs text-state-reject">{error}</p>}

      <div className="grid gap-4 lg:grid-cols-4">
        {COLUMNS.map((column) => {
          const items = data.applications.filter((a) => a.status === column);
          return (
            <div key={column} className="min-w-0">
              <div className="mb-2.5 flex items-center justify-between px-0.5">
                <StatusPill status={column} />
                <span className="font-mono text-xs text-ink-500">{items.length}</span>
              </div>

              <div className="space-y-2.5">
                {items.map((app) => (
                  <button
                    key={app.id}
                    type="button"
                    onClick={() => setSelected(app.id)}
                    className={cx(
                      'w-full rounded-lg border bg-ink-900/60 px-3.5 py-3 text-left transition-colors hover:border-ink-700',
                      selected === app.id ? 'border-flame-500/50' : 'border-ink-800',
                    )}
                  >
                    <p className="truncate text-sm font-medium text-ink-100">{app.role}</p>
                    <p className="mt-0.5 truncate text-xs text-ink-500">{app.company}</p>
                    <p className="mt-2 font-mono text-[11px] text-ink-700">applied {app.appliedAt.slice(0, 10)}</p>
                  </button>
                ))}
                {items.length === 0 && <p className="rounded-lg border border-dashed border-ink-850 px-3 py-6 text-center text-[11px] text-ink-700">empty</p>}
              </div>
            </div>
          );
        })}
      </div>

      {application && (
        <ApplicationDetail
          application={application}
          job={application.jobId ? (jobsById.get(application.jobId) ?? null) : null}
          drafts={data.drafts.filter((d) => d.applicationId === application.id || (application.jobId !== null && d.jobId === application.jobId))}
          onMove={(status) => move(application, status)}
          onClose={() => setSelected(null)}
          onChanged={onChanged}
        />
      )}
    </div>
  );
}

function ApplicationDetail({
  application,
  job,
  drafts,
  onMove,
  onClose,
  onChanged,
}: {
  application: Application;
  job: JobPosting | null;
  drafts: Draft[];
  onMove: (status: ApplicationStatus) => void;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [generating, setGenerating] = useState<DraftType | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function generate(type: DraftType): Promise<void> {
    setGenerating(type);
    setError(null);
    try {
      await apiClient.generateDraft({ type, applicationId: application.id, jobId: application.jobId });
      onChanged();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err));
    } finally {
      setGenerating(null);
    }
  }

  return (
    <Card>
      <CardHeader
        title={`${application.role}${application.company && application.company !== 'Unknown' ? ` · ${application.company}` : ''}`}
        subtitle={job?.analysis?.summary ?? job?.description ?? undefined}
        action={
          <Button variant="ghost" size="sm" onClick={onClose}>
            Close
          </Button>
        }
      />

      <div className="grid gap-5 p-5 lg:grid-cols-[1fr_320px]">
        <div className="min-w-0 space-y-5">
          <section>
            <SectionTitle>Move to</SectionTitle>
            <div className="flex flex-wrap gap-2">
              {NEXT_MOVES[application.status].length === 0 ? (
                <p className="text-xs text-ink-500">Reject is terminal - create a new application to reopen this thread.</p>
              ) : (
                NEXT_MOVES[application.status].map((status) => (
                  <Button key={status} size="sm" onClick={() => onMove(status)}>
                    {status === application.status ? 'Another Interview round' : status}
                  </Button>
                ))
              )}
            </div>
          </section>

          <section>
            <SectionTitle>Drafts</SectionTitle>
            <div className="mb-3 flex flex-wrap gap-2">
              <Button size="sm" variant="primary" onClick={() => generate('cover_letter')} disabled={generating !== null}>
                {generating === 'cover_letter' ? 'Writing…' : 'Generate cover letter'}
              </Button>
              <Button size="sm" onClick={() => generate('follow_up_email')} disabled={generating !== null}>
                {generating === 'follow_up_email' ? 'Writing…' : 'Generate follow-up'}
              </Button>
              {generating && <Spinner />}
            </div>

            {error && <p className="mb-3 rounded-lg border border-state-reject/30 bg-state-reject/8 px-3 py-2 text-xs text-state-reject">{error}</p>}

            {drafts.length === 0 ? (
              <p className="text-xs text-ink-500">No drafts yet.</p>
            ) : (
              <div className="space-y-3">
                {drafts
                  .slice()
                  .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
                  .map((draft) => (
                    <DraftCard key={draft.id} draft={draft} onChanged={onChanged} />
                  ))}
              </div>
            )}
          </section>
        </div>

        <div className="space-y-5">
          <section>
            <SectionTitle>History</SectionTitle>
            <ol className="space-y-2.5 border-l border-ink-800 pl-4">
              {application.transitions.map((transition, index) => (
                <li key={index} className="relative">
                  <span className="absolute -left-[21px] top-1.5 h-1.5 w-1.5 rounded-full bg-ink-700" />
                  <p className="text-xs text-ink-300">
                    {transition.from ? `${transition.from} → ` : ''}
                    <span className="font-medium text-ink-100">{transition.to}</span>
                  </p>
                  <p className="font-mono text-[11px] text-ink-700">
                    {transition.at.slice(0, 10)} · {transition.by}
                  </p>
                  {transition.note && <p className="mt-0.5 text-[11px] text-ink-500">{transition.note}</p>}
                </li>
              ))}
            </ol>
          </section>

          {job && (
            <section>
              <SectionTitle>Posting</SectionTitle>
              <div className="space-y-1.5 text-xs text-ink-300">
                <p className="font-mono text-[11px] text-ink-500">source id {job.sourceId}</p>
                <p>{job.description}</p>
                <div className="flex flex-wrap gap-1.5 pt-1">
                  <Badge>{job.type}</Badge>
                  {job.openTo && <Badge>closes {job.openTo}</Badge>}
                  {job.analysis?.location && <Badge>{job.analysis.location}</Badge>}
                  {job.analysis?.seniority && job.analysis.seniority !== 'unknown' && <Badge>{job.analysis.seniority}</Badge>}
                </div>
                {job.analysis && job.analysis.skills.length > 0 && (
                  <p className="pt-1 text-[11px] text-ink-500">skills: {job.analysis.skills.join(', ')}</p>
                )}
              </div>
            </section>
          )}
        </div>
      </div>
    </Card>
  );
}

function DraftCard({ draft, onChanged }: { draft: Draft; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  async function toggleSent(): Promise<void> {
    setBusy(true);
    try {
      await apiClient.updateDraft(draft.id, { status: draft.status === 'sent' ? 'draft' : 'sent' });
      onChanged();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-lg border border-ink-800 bg-ink-950/50">
      <div className="flex flex-wrap items-center gap-2 border-b border-ink-800 px-3.5 py-2.5">
        <span className="text-xs font-medium text-ink-100">{draft.type === 'cover_letter' ? 'Cover letter' : 'Follow-up email'}</span>
        <Badge tone={draft.status === 'sent' ? 'good' : 'neutral'}>{draft.status}</Badge>
        {draft.sourceId && <Badge>imported · id {draft.sourceId}</Badge>}
        {draft.generation && <Badge tone="flame">${draft.generation.costUsd.toFixed(5)}</Badge>}

        <div className="ml-auto flex gap-1.5">
          <Button size="sm" variant="ghost" onClick={() => setOpen(!open)}>
            {open ? 'Hide' : 'Read'}
          </Button>
          <Button size="sm" variant="ghost" onClick={toggleSent} disabled={busy}>
            {draft.status === 'sent' ? 'Mark unsent' : 'Mark sent'}
          </Button>
        </div>
      </div>

      {open && (
        <div className="space-y-3 px-3.5 py-3">
          <pre className="max-h-72 overflow-y-auto whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-ink-300">{draft.contents}</pre>

          {draft.generation && (
            <div className="rounded-md border border-ink-850 bg-ink-900/60 px-3 py-2.5">
              <p className="text-[11px] font-medium uppercase tracking-wider text-ink-500">Grounded in</p>
              {draft.generation.exemplars.length === 0 ? (
                <p className="mt-1 text-[11px] text-ink-500">No prior drafts qualified - written from the profile alone.</p>
              ) : (
                <ul className="mt-1.5 space-y-1">
                  {draft.generation.exemplars.map((exemplar) => (
                    <li key={exemplar.draftId} className="text-[11px] leading-relaxed text-ink-300">
                      <span className="font-mono text-ink-500">{exemplar.sourceId ? `draft ${exemplar.sourceId}` : exemplar.draftId.slice(0, 12)}</span>
                      {' - '}
                      {exemplar.reason}
                    </li>
                  ))}
                </ul>
              )}
              <p className="mt-2 font-mono text-[11px] text-ink-700">
                {draft.generation.model} · {draft.generation.promptTokens} in / {draft.generation.outputTokens} out ·{' '}
                {draft.generation.latencyMs} ms
              </p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return <h3 className="mb-2.5 text-[11px] font-medium uppercase tracking-wider text-ink-500">{children}</h3>;
}
