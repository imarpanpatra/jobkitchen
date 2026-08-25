/**
 * The overview: funnel counts, what needs chasing, and the cost meter.
 *
 * The cost panel is not decoration. Code Kitchen scores an episode round on ROI
 * and cost-to-scale ("Mileage kitna deti hai"), so this reports measured spend
 * per generation and extrapolates it, from the token counts Vertex returned -
 * not from an estimate.
 */

import type { Application, Draft, JobPosting, Nudge } from '../../shared/types';
import type { UsageSummary } from '../lib/api';
import { Badge, Card, CardHeader, Empty, Stat, StatusPill } from '../components/ui';

export function DashboardView({
  applications,
  jobs,
  drafts,
  nudges,
  usage,
}: {
  applications: Application[];
  jobs: JobPosting[];
  drafts: Draft[];
  nudges: Nudge[];
  usage: UsageSummary | null;
}) {
  const pending = nudges.filter((n) => n.state === 'pending');
  const generated = drafts.filter((d) => d.generation);
  const imported = drafts.filter((d) => d.sourceId);
  const offers = applications.filter((a) => a.status === 'Offer').length;
  const interviews = applications.filter((a) => a.status === 'Interview').length;

  const responseRate = applications.length > 0 ? Math.round(((interviews + offers) / applications.length) * 100) : 0;

  return (
    <div className="space-y-5">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Postings ingested" value={String(jobs.length)} hint={`${jobs.filter((j) => j.analysis).length} analysed by Gemini`} />
        <Stat label="Tracked applications" value={String(applications.length)} hint={`${interviews} at interview · ${offers} offer(s)`} />
        <Stat label="Drafts on file" value={String(drafts.length)} hint={`${imported.length} imported · ${generated.length} generated`} />
        <Stat
          label="Needs chasing"
          value={String(pending.length)}
          tone={pending.length > 0 ? 'flame' : undefined}
          hint={pending.length === 0 ? 'nothing overdue' : 'open the Nudges tab'}
        />
      </div>

      <div className="grid gap-5 lg:grid-cols-[1fr_360px]">
        <Card>
          <CardHeader title="The funnel" subtitle={`${responseRate}% of tracked applications have moved past Applied.`} />
          {applications.length === 0 ? (
            <Empty title="Nothing tracked yet." hint="Import the datasets, then track a posting to watch it move." />
          ) : (
            <div className="space-y-3 p-5">
              {(['Applied', 'Interview', 'Offer', 'Reject'] as const).map((status) => {
                const count = applications.filter((a) => a.status === status).length;
                const share = applications.length > 0 ? (count / applications.length) * 100 : 0;
                return (
                  <div key={status}>
                    <div className="mb-1.5 flex items-center justify-between">
                      <StatusPill status={status} />
                      <span className="font-mono text-xs text-ink-500">
                        {count} · {Math.round(share)}%
                      </span>
                    </div>
                    <div className="h-1.5 overflow-hidden rounded-full bg-ink-850">
                      <div
                        className="h-full rounded-full transition-[width] duration-500"
                        style={{
                          width: `${share}%`,
                          background: `var(--color-state-${status.toLowerCase()})`,
                        }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </Card>

        <Card>
          <CardHeader title="Mileage" subtitle="Measured Gemini spend, from the token counts Vertex returned." />
          {!usage || usage.calls === 0 ? (
            <Empty title="No generations yet." hint="Cost is reported once something has actually been generated - no estimates here." />
          ) : (
            <div className="space-y-3.5 p-5">
              <Line label="Generations" value={String(usage.calls)} />
              <Line label="Total spend" value={`$${usage.costUsd.toFixed(5)}`} />
              <Line label="Cost per generation" value={`$${(usage.costUsd / usage.calls).toFixed(5)}`} />
              <Line label="Projected per 1,000" value={`$${usage.projectedCostPer1000Usd.toFixed(2)}`} accent />
              <Line label="Median latency" value={`${usage.avgLatencyMs} ms`} />
              <Line label="Tokens in / out" value={`${usage.promptTokens.toLocaleString()} / ${usage.outputTokens.toLocaleString()}`} />

              <div className="border-t border-ink-850 pt-3">
                <p className="mb-2 text-[11px] font-medium uppercase tracking-wider text-ink-500">By operation</p>
                <div className="flex flex-wrap gap-1.5">
                  {Object.entries(usage.byOperation).map(([operation, bucket]) => (
                    <Badge key={operation}>
                      {operation.replace(/_/g, ' ')} · {bucket.calls} · ${bucket.costUsd.toFixed(5)}
                    </Badge>
                  ))}
                </div>
              </div>
            </div>
          )}
        </Card>
      </div>

      {pending.length > 0 && (
        <Card>
          <CardHeader title="Chase these today" subtitle="Raised by the scheduled sweep." />
          <ul className="divide-y divide-ink-850">
            {pending.slice(0, 5).map((nudge) => (
              <li key={nudge.id} className="px-5 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-sm text-ink-100">{nudge.title}</p>
                  <Badge tone="flame">{nudge.ruleId}</Badge>
                </div>
                <p className="mt-0.5 text-xs text-ink-500">{nudge.body}</p>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}

function Line({ label, value, accent }: { label: string; value: string; accent?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <span className="text-xs text-ink-500">{label}</span>
      <span className={`font-mono text-sm tabular-nums ${accent ? 'text-flame-400' : 'text-ink-100'}`}>{value}</span>
    </div>
  );
}
