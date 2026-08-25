/**
 * Historical outcome analysis: what is converting, and what to do next.
 *
 * Everything here is derived from the corpus by a pure function on the server —
 * no model call, nothing stored — so it is always consistent with what the rest
 * of the app shows and costs nothing to refresh.
 *
 * The design rule is that no claim appears without the numbers behind it. Every
 * insight carries its evidence and a confidence derived from sample size, and
 * below the sample floor the panel says how much more data it needs rather than
 * drawing a trend line through three points.
 */

import { useEffect, useState } from 'react';
import type { Insight, InsightsReport, SegmentStats } from '../../shared/types';
import { apiClient, ApiError } from '../lib/api';
import { Badge, Card, CardHeader, Empty, Spinner, Stat, cx } from '../components/ui';

export function InsightsView() {
  const [report, setReport] = useState<InsightsReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        const next = await apiClient.insights();
        if (!cancelled) setReport(next);
      } catch (err) {
        if (!cancelled) setError(err instanceof ApiError ? err.message : String(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  if (loading) return <Spinner label="Analysing outcomes…" />;
  if (error) {
    return <p className="rounded-lg border border-state-reject/30 bg-state-reject/8 px-4 py-2.5 text-xs text-state-reject">{error}</p>;
  }
  if (!report) return <Empty title="No insights yet." hint="Track a few applications and come back." />;

  const { funnel } = report;

  return (
    <div className="grid gap-5">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Tracked" value={String(funnel.total)} hint="applications in the funnel" />
        <Stat
          label="Reached interview"
          value={String(funnel.interview)}
          hint={`${pct(funnel.interview, funnel.total)}% — counted from full history, so one that ended in a rejection still counts`}
        />
        <Stat label="Reached offer" value={String(funnel.offer)} tone={funnel.offer > 0 ? 'good' : undefined} hint={`${funnel.offerRate}%`} />
        <Stat label="Rejected" value={String(funnel.reject)} hint={`${pct(funnel.reject, funnel.total)}%`} />
      </div>

      <Card>
        <CardHeader
          title="What to do next"
          subtitle="Each claim carries the numbers behind it, and a confidence that comes from how much data it rests on."
        />
        {report.insights.length === 0 ? (
          <Empty title="Nothing stands out yet." hint="No segment differs from the baseline by enough to be worth acting on." />
        ) : (
          <ul className="divide-y divide-ink-850">
            {report.insights.map((insight, index) => (
              <InsightRow key={`${insight.kind}-${index}`} insight={insight} />
            ))}
          </ul>
        )}
      </Card>

      {report.segments.length > 0 && (
        <Card>
          <CardHeader
            title="Conversion by segment"
            subtitle={`Segments with fewer than three applications are left out rather than shown with a rate nobody should trust. Baseline is ${funnel.advancedRate}%.`}
          />
          <ul className="divide-y divide-ink-850">
            {report.segments.map((segment) => (
              <SegmentRow key={`${segment.dimension}-${segment.label}`} segment={segment} baseline={funnel.advancedRate} />
            ))}
          </ul>
        </Card>
      )}

      {report.topGaps.length > 0 && (
        <Card>
          <CardHeader
            title="Recurring skill gaps"
            subtitle="Skills the postings you track keep asking for that your profile does not list. Ranked by how often they recur."
          />
          <div className="flex flex-wrap gap-2 px-5 py-4">
            {report.topGaps.map((gap) => (
              <span key={gap.skill} className="flex items-center gap-1.5 rounded-lg border border-ink-800 bg-ink-850/50 px-2.5 py-1.5">
                <span className="text-xs text-ink-100">{gap.skill}</span>
                <span className="font-mono text-[10px] text-flame-500">×{gap.count}</span>
              </span>
            ))}
          </div>
        </Card>
      )}
    </div>
  );
}

function InsightRow({ insight }: { insight: Insight }) {
  const tone = insight.kind === 'recommendation' ? 'flame' : insight.kind === 'caution' ? 'warn' : 'neutral';

  return (
    <li className="px-5 py-4">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={tone}>{insight.kind}</Badge>
        <p className="text-sm font-medium text-ink-100">{insight.headline}</p>
        <span
          className={cx(
            'ml-auto font-mono text-[10px] uppercase tracking-wider',
            insight.confidence === 'high' ? 'text-state-offer' : insight.confidence === 'medium' ? 'text-state-interview' : 'text-ink-700',
          )}
          title="Derived from the number of applications the claim rests on"
        >
          {insight.confidence} confidence
        </span>
      </div>
      <p className="mt-1.5 text-xs leading-relaxed text-ink-500">{insight.detail}</p>
      <p className="mt-1.5 font-mono text-[11px] text-ink-700">{insight.evidence}</p>
    </li>
  );
}

function SegmentRow({ segment, baseline }: { segment: SegmentStats; baseline: number }) {
  const delta = segment.rate - baseline;

  return (
    <li className="flex flex-wrap items-center gap-3 px-5 py-3">
      <span className="font-mono text-[10px] uppercase tracking-wider text-ink-700">{segment.dimension}</span>
      <span className="text-sm text-ink-100">{segment.label}</span>
      <div className="ml-auto flex items-center gap-3">
        <span className="text-[11px] text-ink-700">
          {segment.advanced}/{segment.total}
        </span>
        <div className="h-1.5 w-20 overflow-hidden rounded-full bg-ink-850">
          <div className="h-full rounded-full bg-flame-500" style={{ width: `${segment.rate}%` }} />
        </div>
        <span className="w-10 text-right font-mono text-[11px] text-ink-300">{segment.rate}%</span>
        <span
          className={cx(
            'w-12 text-right font-mono text-[11px]',
            delta > 0 ? 'text-state-offer' : delta < 0 ? 'text-state-reject' : 'text-ink-700',
          )}
        >
          {delta > 0 ? '+' : ''}
          {delta}
        </span>
      </div>
    </li>
  );
}

function pct(part: number, whole: number): number {
  return whole === 0 ? 0 : Math.round((part / whole) * 100);
}
